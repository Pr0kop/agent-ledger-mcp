import seedPricing from '../pricing.json' with { type: 'json' };
import { createDiskStore } from './cache.js';
import { loadConfig } from './config.js';
import { ratio, reconcile, sumResponses } from './cost.js';
import { createFingerprinter, loadOrCreateSalt } from './fingerprint.js';
import { allResponses, loadLedger, type Ledger } from './ledger.js';
import { createStderrLogger, isFsError } from './log.js';
import { claudeCodeAdapter } from './parser/claude-code.js';
import {
  loadPricing,
  lookupModel,
  parsePricing,
  priceResponse,
  tierSurchargeNano,
  type ModelPricing,
  type PricingTable,
} from './pricing.js';
import { USAGE_GAPS, type ModelUsageEntry, type ResponseEvent, type UsageGap } from './types.js';
import { VERSION } from './version.js';
import { byString } from './order.js';

export const KNOWN_RECORD_TYPES: readonly string[] = [
  'assistant',
  'user',
  'system',
  'cost-state',
  'ai-title',
  'attachment',
  'api-request',
  'api-request-blob',
  'api-request-shape',
  'api-request-route',
  'mode',
  'permission-mode',
  'last-prompt',
  'session-owner',
  'atis-latch',
  'queue-operation',
  'tools-used',
  'data-flow-records',
  'data-flow-incomplete',
  'pr-link',
  'agent-name',
  'frame-link',
  'fork-context-ref',
  'derived-from',
  'continued-in',
  'artifact-comment-monitor',
  'artifact-autoreact-ledger',
  'file-history-snapshot',
  'file-history-delta',
];
export const KNOWN_RECORD_PREFIXES: readonly string[] = ['file-history-'];

export interface DoctorReport {
  version: string;
  transcripts: {
    projects: number;
    main: number;
    subagents: number;
    unreadable: number;
    projects_dir_missing: boolean;
    duplicate_session_ids: number;
  };
  lines: { total: number; malformed: number; truncated_last: number };
  claude_code_versions: Record<string, number>;
  record_types: Record<string, number>;
  unknown_record_types: Record<string, number>;
  missing_fields: Record<string, number>;
  unknown_usage_keys: Record<string, number>;
  usage_mismatch_lines: number;
  iteration_types: Record<string, number>;
  /** Per model, the responses with each usage gap (only gaps that occur). */
  usage_incomplete: Record<string, Partial<Record<UsageGap, number>>>;
  reconciliation: {
    sessions: number;
    with_cost_state: number;
    ok: number;
    partial: number;
    mismatch: number;
    coverage_min: number | null;
    coverage_median: number | null;
    coverage_max: number | null;
  };
  price_check: {
    model: string;
    known: boolean;
    verified: boolean | null;
    sessions: number;
    ratio: number | null;
    note: string | null;
  }[];
  unpriced_in_transcripts: Record<string, number>;
}

type Counts = Map<string, number>;

const bump = (m: Counts, key: string, by = 1): void => {
  m.set(key, (m.get(key) ?? 0) + by);
};
const sortedRecord = (m: Counts): Record<string, number> => Object.fromEntries([...m].sort(([a], [b]) => byString(a, b)));
const mergeInto = (m: Counts, from: Record<string, number>): void => {
  for (const [key, n] of Object.entries(from)) bump(m, key, n);
};

function isKnownType(type: string): boolean {
  return KNOWN_RECORD_TYPES.includes(type) || KNOWN_RECORD_PREFIXES.some((p) => type.startsWith(p));
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = sorted.length >> 1;
  const value = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return ratio(value);
}

interface ModelAcc {
  sessions: number;
  input: number;
  output: number;
  cacheRead: number;
  write5m: number;
  write1h: number;
  webSearch: number;
  costUSD: number;
}

/** Transcript responses per model (date suffix removed) that cost-state may price differently. */
interface Special {
  speed: number; // speed other than standard
  geo: number; // inference geo other than global
}
const baseModel = (model: string): string => model.replace(/-\d{8}$/, '');

/**
 * Transcript responses of a model (date suffix removed) priced above a tier threshold, counted only
 * in sessions whose cost-state names that model, with the sum of what their tier adds to base prices.
 */
interface TierAcc {
  responses: number;
  surchargeNano: number;
}

function addUsage(into: ModelAcc, from: ModelUsageEntry): void {
  into.input += from.inputTokens;
  into.output += from.outputTokens;
  into.cacheRead += from.cacheReadInputTokens;
  into.webSearch += from.webSearchRequests;
  into.costUSD += from.costUSD;
  // Per entry: a split (either part present) wins, otherwise all cache creation counts as 5 minute writes.
  if (from.cacheCreationEphemeral5mInputTokens !== null || from.cacheCreationEphemeral1hInputTokens !== null) {
    into.write5m += from.cacheCreationEphemeral5mInputTokens ?? 0;
    into.write1h += from.cacheCreationEphemeral1hInputTokens ?? 0;
  } else {
    into.write5m += from.cacheCreationInputTokens;
  }
}

function priceCheck(
  model: string,
  acc: ModelAcc,
  table: PricingTable,
  special: Special | undefined,
  tier: TierAcc | undefined,
): DoctorReport['price_check'][number] {
  const check = priceCheckBase(model, acc, table, tier);
  // Claude Code's cost per model may include premiums the check prices at standard rates.
  const notes = check.note === null ? [] : [check.note];
  if (special !== undefined && special.speed > 0) notes.push(`transcripts show ${special.speed} non-standard speed responses`);
  if (special !== undefined && special.geo > 0) notes.push(`transcripts show ${special.geo} non-global geo responses`);
  return { ...check, note: notes.length === 0 ? null : notes.join('; ') };
}

function priceCheckBase(
  model: string,
  acc: ModelAcc,
  table: PricingTable,
  tier: TierAcc | undefined,
): DoctorReport['price_check'][number] {
  const entry = lookupModel(table, model);
  const base = { model, known: entry !== null, verified: entry === null ? null : entry.verified, sessions: acc.sessions };
  if (entry === null) return { ...base, ratio: null, note: 'unknown model' };

  // Same pricing code path as the transcripts, on the summed counts and without tier pricing.
  const flat: ModelPricing = { ...entry };
  delete flat.tiers;
  const flatTable: PricingTable = { ...table, models: { ...table.models, [model]: flat } };
  const event: ResponseEvent = {
    msgId: '',
    model,
    ts: null,
    usage: {
      input: acc.input,
      output: acc.output,
      cache_read: acc.cacheRead,
      cache_write_5m: acc.write5m,
      cache_write_1h: acc.write1h,
    },
    speed: 'standard',
    webSearchRequests: acc.webSearch,
    gitBranch: null,
    isSidechain: false,
    toolCalls: [],
    usageGaps: [],
  };
  const cost = priceResponse(event, flatTable);
  if (cost.nano === null) {
    return { ...base, ratio: null, note: `missing price for ${cost.unpricedCategory ?? 'unknown'}` };
  }
  if (cost.unpricedWebSearch > 0) return { ...base, ratio: null, note: 'missing price for web search' };
  if (!(acc.costUSD > 0)) return { ...base, ratio: null, note: 'no reported cost' };
  const reportedNano = acc.costUSD * 1e9;
  if (entry.tiers === undefined || entry.tiers.length === 0) return { ...base, ratio: ratio(cost.nano / reportedNano), note: null };
  // The aggregates cannot say which responses crossed a threshold; the transcripts can, so the
  // second ratio adds the tier surcharge of those responses to the base-price estimate.
  const above = tier?.responses ?? 0;
  const withTiers = ratio((cost.nano + (tier?.surchargeNano ?? 0)) / reportedNano);
  return {
    ...base,
    ratio: ratio(cost.nano / reportedNano),
    note: `tiered: base prices used; ${above} responses above a tier threshold; ratio with their tier surcharge ${withTiers}`,
  };
}

export function buildDoctorReport(ledger: Ledger, table: PricingTable): DoctorReport {
  const versions: Counts = new Map();
  const types: Counts = new Map();
  const missing: Counts = new Map();
  const usageKeys: Counts = new Map();
  const iterationTypes: Counts = new Map();
  const unpriced: Counts = new Map();
  const models = new Map<string, ModelAcc>();
  const gaps = new Map<string, Counts>();
  const special = new Map<string, Special>();
  const tiered = new Map<string, TierAcc>();
  let total = 0;
  let malformed = 0;
  let truncated = 0;
  let mismatch = 0;
  const rec = { with_cost_state: 0, ok: 0, partial: 0, mismatch: 0 };
  const coverages: number[] = [];

  for (const session of ledger.sessions) {
    for (const t of [session.main, ...session.subagents]) {
      const s = t.summary;
      bump(versions, s.version ?? '(none)');
      total += s.stats.lines;
      malformed += s.stats.malformed;
      if (s.stats.truncatedLast) truncated += 1;
      mismatch += s.stats.usageMismatch;
      mergeInto(types, s.stats.recordTypes);
      mergeInto(missing, s.stats.missingFields);
      mergeInto(usageKeys, s.stats.unknownUsageKeys);
      mergeInto(iterationTypes, s.stats.iterationTypes);
    }
    const responses = allResponses(session, true);
    for (const r of responses) {
      const key = priceResponse(r, table).unpricedKey;
      if (key !== null) bump(unpriced, key);
      if (r.usageGaps.length > 0) {
        const perModel = gaps.get(r.model) ?? new Map<string, number>();
        for (const gap of r.usageGaps) bump(perModel, gap);
        gaps.set(r.model, perModel);
      }
      const geo = r.usageGaps.includes('geo_non_global');
      if (r.speed !== 'standard' || geo) {
        const entry = special.get(baseModel(r.model)) ?? { speed: 0, geo: 0 };
        if (r.speed !== 'standard') entry.speed += 1;
        if (geo) entry.geo += 1;
        special.set(baseModel(r.model), entry);
      }
    }
    const cs = session.main.summary.costState;
    const result = reconcile(sumResponses(responses, table).nano, cs);
    if (result !== null) {
      rec.with_cost_state += 1;
      rec[result.status] += 1;
      coverages.push(result.coverage);
    }
    if (cs !== null) {
      const named = new Set(Object.keys(cs.modelUsage).map(baseModel));
      for (const r of responses) {
        // Tiers apply to standard speed only (fast has its own prices).
        if (r.usage === null || r.speed !== 'standard' || !named.has(baseModel(r.model))) continue;
        const entry = lookupModel(table, r.model);
        const surcharge = entry === null ? null : tierSurchargeNano(entry, r.usage);
        if (surcharge === null) continue;
        const t = tiered.get(baseModel(r.model)) ?? { responses: 0, surchargeNano: 0 };
        t.responses += 1;
        t.surchargeNano += surcharge;
        tiered.set(baseModel(r.model), t);
      }
      for (const [model, usage] of Object.entries(cs.modelUsage)) {
        const acc = models.get(model) ?? {
          sessions: 0, input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0, webSearch: 0, costUSD: 0,
        };
        acc.sessions += 1;
        addUsage(acc, usage);
        models.set(model, acc);
      }
    }
  }
  coverages.sort((a, b) => a - b);
  const typeRecord = sortedRecord(types);
  const st = ledger.stats;
  return {
    version: VERSION,
    transcripts: {
      projects: st.projects,
      main: st.mainFiles,
      subagents: st.subagentFiles,
      unreadable: st.unreadable,
      projects_dir_missing: st.projectsDirMissing,
      duplicate_session_ids: st.duplicateSessionIds,
    },
    lines: { total, malformed, truncated_last: truncated },
    claude_code_versions: sortedRecord(versions),
    record_types: typeRecord,
    unknown_record_types: Object.fromEntries(Object.entries(typeRecord).filter(([type]) => !isKnownType(type))),
    missing_fields: sortedRecord(missing),
    unknown_usage_keys: sortedRecord(usageKeys),
    usage_mismatch_lines: mismatch,
    iteration_types: sortedRecord(iterationTypes),
    usage_incomplete: Object.fromEntries(
      [...gaps.keys()].sort(byString).map((model) => {
        const counts = gaps.get(model)!;
        return [model, Object.fromEntries(USAGE_GAPS.filter((g) => counts.has(g)).map((g) => [g, counts.get(g)!]))];
      }),
    ),
    reconciliation: {
      sessions: ledger.sessions.length,
      ...rec,
      coverage_min: coverages.length === 0 ? null : coverages[0]!,
      coverage_median: median(coverages),
      coverage_max: coverages.length === 0 ? null : coverages[coverages.length - 1]!,
    },
    price_check: [...models.keys()]
      .sort(byString)
      .map((model) =>
        priceCheck(model, models.get(model)!, table, special.get(baseModel(model)), tiered.get(baseModel(model))),
      ),
    unpriced_in_transcripts: sortedRecord(unpriced),
  };
}

const show = (v: number | boolean | string | null): string => (v === null ? 'n/a' : String(v));

export function formatDoctor(r: DoctorReport): string {
  const lines: string[] = [];
  const fact = (label: string, value: number | boolean | string | null): void => {
    lines.push(`${label} ${show(value)}`);
  };
  const facts = (label: string, record: Record<string, number>): void => {
    for (const [key, n] of Object.entries(record)) lines.push(`${label} ${key} ${n}`);
  };
  fact('version', r.version);
  fact('projects', r.transcripts.projects);
  fact('main_transcripts', r.transcripts.main);
  fact('subagent_transcripts', r.transcripts.subagents);
  fact('unreadable', r.transcripts.unreadable);
  fact('projects_dir_missing', r.transcripts.projects_dir_missing);
  fact('duplicate_session_ids', r.transcripts.duplicate_session_ids);
  fact('lines', r.lines.total);
  fact('malformed', r.lines.malformed);
  fact('truncated_last', r.lines.truncated_last);
  facts('claude_code_version', r.claude_code_versions);
  facts('record_type', r.record_types);
  facts('unknown_record_type', r.unknown_record_types);
  facts('missing_field', r.missing_fields);
  facts('unknown_usage_key', r.unknown_usage_keys);
  fact('usage_mismatch_lines', r.usage_mismatch_lines);
  facts('iteration_type', r.iteration_types);
  for (const [model, counts] of Object.entries(r.usage_incomplete)) {
    for (const [gap, n] of Object.entries(counts)) lines.push(`usage_incomplete ${model} ${gap} ${n}`);
  }
  fact('sessions', r.reconciliation.sessions);
  fact('with_cost_state', r.reconciliation.with_cost_state);
  fact('reconciliation_ok', r.reconciliation.ok);
  fact('reconciliation_partial', r.reconciliation.partial);
  fact('reconciliation_mismatch', r.reconciliation.mismatch);
  fact('coverage_min', r.reconciliation.coverage_min);
  fact('coverage_median', r.reconciliation.coverage_median);
  fact('coverage_max', r.reconciliation.coverage_max);
  for (const p of r.price_check) {
    lines.push(
      `price_check ${p.model} known=${p.known} verified=${show(p.verified)} sessions=${p.sessions} ratio=${show(p.ratio)} note=${show(p.note)}`,
    );
  }
  facts('unpriced_in_transcripts', r.unpriced_in_transcripts);
  return `${lines.join('\n')}\n`;
}

export interface CliIo {
  env: Record<string, string | undefined>;
  cwd: string;
  homedir: string;
  out: (s: string) => void;
  err: (s: string) => void;
}

const USAGE =
  'Usage: node dist/cli.js doctor [--json]\n' +
  'Prints counts only (no paths, titles or transcript text); reads AGENT_LEDGER_CLAUDE_DIR, else CLAUDE_CONFIG_DIR, else ~/.claude.\n';

async function runDoctor(io: CliIo): Promise<DoctorReport> {
  const config = loadConfig(io.env, io.cwd, io.homedir);
  const logger = createStderrLogger((line) => io.err(line));
  if (config.relativePathsIgnored > 0) logger.event('relative_path_ignored', { count: config.relativePathsIgnored });
  const adapter = claudeCodeAdapter;
  const fp = createFingerprinter(await loadOrCreateSalt(config.configDir, logger));
  const pricing = await loadPricing(parsePricing(seedPricing), config.pricingOverridePath);
  if (pricing.overrideInvalid) logger.event('pricing_override_invalid');
  const store = await createDiskStore({ cacheDir: config.cacheDir, fp, parser: adapter, logger });
  const ledger = await loadLedger({ claudeDir: config.claudeDir, fp, adapter, store, logger });
  return buildDoctorReport(ledger, pricing.table);
}

/** The only text printed for a failure: its kind, never the error message (it may carry a path). */
export function failureLine(error: unknown): string {
  const kind = isFsError(error) ? 'file system error' : 'unexpected error';
  return `agent-ledger doctor failed (${kind}); details are not printed to protect transcript privacy.\n`;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help') {
    io.out(USAGE);
    return 0;
  }
  const json = argv.length === 2 && argv[1] === '--json';
  if (argv[0] !== 'doctor' || (argv.length > 1 && !json)) {
    io.err(USAGE);
    return 2;
  }
  try {
    const report = await runDoctor(io);
    io.out(json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctor(report));
    return 0;
  } catch (error) {
    io.err(failureLine(error));
    return 1;
  }
}
