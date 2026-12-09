import { createReadStream } from 'node:fs';
import { canonicalJson, type Fingerprinter } from '../fingerprint.js';
import { OTHER, SAFE_ID, SAFE_MODEL, SAFE_TOOL } from '../safe.js';
import {
  USAGE_GAPS,
  type CostStateEvent,
  type FileSummary,
  type ModelUsageEntry,
  type ResponseEvent,
  type TokenCounts,
  type ToolCallEvent,
  type ToolResultEvent,
  type UsageGap,
} from '../types.js';
import type { TranscriptAdapter } from './adapter.js';

export const PARSER_VERSION = 5; // bump on any FileSummary change

export const USAGE_KEYS: readonly string[] = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'cache_creation',
  'speed',
  'service_tier',
  'server_tool_use',
  'iterations',
  'inference_geo',
  // A breakdown of output_tokens (such as the thinking tokens among them), not tokens on top of
  // them: pricing output_tokens already covers it, so it is known and not priced again.
  'output_tokens_details',
];

export const MISSING_FIELD_KEYS: readonly string[] = [
  'assistant.message.id',
  'assistant.message.model',
  'assistant.message.usage',
  'assistant.timestamp',
  'usage.input_tokens',
  'usage.output_tokens',
  'usage.cache_read_input_tokens',
  'usage.cache_creation_input_tokens',
  'tool_result.tool_use_id',
  'cost-state.totalCostUSD',
  'usage.cache_creation.split',
  'usage.server_tool_use.web_search_requests',
  'system.durationMs',
  'user.timestamp',
  'system.timestamp',
  'tool_use.id',
];

const SAFE_STAT = /^[A-Za-z0-9_.-]{1,40}$/;
/** An ISO date and time; a value that passes is stored as `new Date(ms).toISOString()`. */
const SAFE_TS = /^\d{4}-\d{2}-\d{2}T[0-9Z:.+-]{1,29}$/;
const KNOWN_CACHE_CREATION_KEYS = ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'];
const KNOWN_SERVER_TOOL_KEYS = ['web_search_requests', 'web_fetch_requests'];
const ITERATION_TOKEN_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const;
/** Branch and project folder names: no control or format characters and no line or paragraph separators. */
const SAFE_BRANCH = /^[^\p{Cc}\p{Cf}\u2028\u2029]{1,200}$/u;
const TITLE_MAX = 80;

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
/** Token and request counts and durations: anything else is rejected and left out of the price. */
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** Far above what one response can use; a larger token or request count is rejected, so sums stay exact. */
const MAX_PER_RESPONSE = 1e9;
const isTokenCount = (value: unknown): value is number => isCount(value) && value <= MAX_PER_RESPONSE;
/** A count that is there but rejected; an absent or null one is only a missing field. */
const isRejectedCount = (value: unknown): boolean => value !== undefined && value !== null && !isTokenCount(value);
const safeStat = (value: string): string => (SAFE_STAT.test(value) ? value : OTHER);
const safeBranch = (value: unknown): string | null =>
  typeof value !== 'string' || value === '' ? null : SAFE_BRANCH.test(value) ? value : OTHER;
const safeModel = (value: string): string => (SAFE_MODEL.test(value) ? value : OTHER);

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function toRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries(map);
}

function timestampOf(record: Obj): string | null {
  const ts = record.timestamp;
  if (typeof ts !== 'string' || !SAFE_TS.test(ts)) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Splits a file into lines on the byte level so an unterminated final segment is known. A yielded
 * buffer may share memory with the read chunk: use it before asking for the next line.
 */
async function* readLines(path: string): AsyncGenerator<{ bytes: Buffer; terminated: boolean }> {
  let pending: Buffer[] = [];
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    let start = 0;
    for (;;) {
      const index = chunk.indexOf(10, start);
      if (index < 0) {
        if (start < chunk.length) pending.push(chunk.subarray(start));
        break;
      }
      const piece = chunk.subarray(start, index);
      yield { bytes: pending.length === 0 ? piece : Buffer.concat([...pending, piece]), terminated: true };
      pending = [];
      start = index + 1;
    }
  }
  const rest = Buffer.concat(pending);
  if (rest.length > 0) yield { bytes: rest, terminated: false };
}

const AI_TITLE = Buffer.from('"ai-title"');

interface Draft {
  response: ResponseEvent;
  calls: { index: number; order: number; call: ToolCallEvent }[];
  firstUsage: string;
  toolIds: Set<string>;
}

interface ParseMaps {
  missing: Map<string, number>;
  unknown: Map<string, number>;
  iterationTypes: Map<string, number>;
}

/**
 * Flags the usage shapes whose billed tokens may exceed the top-level counts (see USAGE_GAPS).
 * The usual shape, one `message` entry equal to the top level and geo `global`, gives none.
 */
function iterationGaps(raw: unknown, top: Record<(typeof ITERATION_TOKEN_KEYS)[number], number>, m: ParseMaps, gaps: Set<UsageGap>): void {
  if (!Array.isArray(raw)) return;
  if (raw.length > 1) gaps.add('iterations_multi');
  for (const entry of raw) {
    const type = isObj(entry) && typeof entry.type === 'string' ? safeStat(entry.type) : '(none)';
    bump(m.iterationTypes, type);
    if (type !== 'message') gaps.add('iterations_other_type');
  }
  const only: unknown = raw[0];
  if (raw.length === 1 && isObj(only) && ITERATION_TOKEN_KEYS.some((key) => isTokenCount(only[key]) && only[key] !== top[key])) {
    gaps.add('iterations_mismatch');
  }
}

function mapUsage(usage: Obj, m: ParseMaps): { tokens: TokenCounts; gaps: UsageGap[]; webSearchRequests: number } {
  const gaps = new Set<UsageGap>();
  // A rejected count is left out of the price (used as 0, or a cache write split replaced from the
  // total), so the response's cost is a lower bound.
  const check = (value: unknown): void => {
    if (isRejectedCount(value)) gaps.add('usage_count_invalid');
  };
  const tokens = (key: string): number => {
    const value = usage[key];
    if (isTokenCount(value)) return value;
    bump(m.missing, `usage.${key}`);
    check(value);
    return 0;
  };
  const input = tokens('input_tokens');
  const output = tokens('output_tokens');
  const cacheRead = tokens('cache_read_input_tokens');
  const total = usage.cache_creation_input_tokens;
  const totalOk = isTokenCount(total);
  if (!totalOk) {
    bump(m.missing, 'usage.cache_creation_input_tokens');
    check(total);
  }

  let write5m: number;
  let write1h = 0;
  const split = usage.cache_creation;
  if (isObj(split)) {
    write5m = isTokenCount(split.ephemeral_5m_input_tokens) ? split.ephemeral_5m_input_tokens : 0;
    write1h = isTokenCount(split.ephemeral_1h_input_tokens) ? split.ephemeral_1h_input_tokens : 0;
    check(split.ephemeral_5m_input_tokens);
    check(split.ephemeral_1h_input_tokens);
    if (totalOk && write5m + write1h !== total) {
      write5m = Math.max(0, write5m + (total - write5m - write1h));
      bump(m.missing, 'usage.cache_creation.split');
    }
    for (const [key, value] of Object.entries(split)) {
      if (KNOWN_CACHE_CREATION_KEYS.includes(key)) continue;
      bump(m.unknown, `cache_creation.${safeStat(key)}`);
      // The split repair above folds such tokens into 5 minute writes.
      if (key.startsWith('ephemeral_') && typeof value === 'number' && value > 0) gaps.add('cache_tier_unknown');
    }
  } else {
    write5m = totalOk ? total : 0;
  }
  let webSearchRequests = 0;
  const tool = usage.server_tool_use;
  if (isObj(tool)) {
    if (isTokenCount(tool.web_search_requests)) webSearchRequests = tool.web_search_requests;
    else if (tool.web_search_requests !== undefined) {
      bump(m.missing, 'usage.server_tool_use.web_search_requests');
      check(tool.web_search_requests);
    }
    for (const key of Object.keys(tool)) {
      if (!KNOWN_SERVER_TOOL_KEYS.includes(key)) bump(m.unknown, `server_tool_use.${safeStat(key)}`);
    }
  }
  for (const key of Object.keys(usage)) {
    if (!USAGE_KEYS.includes(key)) bump(m.unknown, safeStat(key));
  }
  const top = {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: totalOk ? total : 0,
  };
  iterationGaps(usage.iterations, top, m, gaps);
  if (typeof usage.inference_geo === 'string' && usage.inference_geo !== 'global') gaps.add('geo_non_global');
  return {
    tokens: { input, output, cache_read: cacheRead, cache_write_5m: write5m, cache_write_1h: write1h },
    gaps: USAGE_GAPS.filter((g) => gaps.has(g)),
    webSearchRequests,
  };
}

function errorText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isObj(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function readCostState(record: Obj): CostStateEvent | null {
  if (!isNum(record.totalCostUSD)) return null;
  const modelUsage = new Map<string, ModelUsageEntry>();
  if (isObj(record.modelUsage)) {
    for (const [rawModel, raw] of Object.entries(record.modelUsage)) {
      if (!isObj(raw)) continue;
      const num = (key: string): number => (isNum(raw[key]) ? raw[key] : 0);
      const nullable = (key: string): number | null => (isNum(raw[key]) ? raw[key] : null);
      const entry: ModelUsageEntry = {
        inputTokens: num('inputTokens'),
        outputTokens: num('outputTokens'),
        cacheReadInputTokens: num('cacheReadInputTokens'),
        cacheCreationInputTokens: num('cacheCreationInputTokens'),
        cacheCreationEphemeral5mInputTokens: nullable('cacheCreationEphemeral5mInputTokens'),
        cacheCreationEphemeral1hInputTokens: nullable('cacheCreationEphemeral1hInputTokens'),
        webSearchRequests: num('webSearchRequests'),
        costUSD: num('costUSD'),
      };
      const model = safeModel(rawModel);
      const prev = modelUsage.get(model);
      modelUsage.set(
        model,
        prev === undefined
          ? entry
          : {
              inputTokens: prev.inputTokens + entry.inputTokens,
              outputTokens: prev.outputTokens + entry.outputTokens,
              cacheReadInputTokens: prev.cacheReadInputTokens + entry.cacheReadInputTokens,
              cacheCreationInputTokens: prev.cacheCreationInputTokens + entry.cacheCreationInputTokens,
              cacheCreationEphemeral5mInputTokens: addNullable(
                prev.cacheCreationEphemeral5mInputTokens,
                entry.cacheCreationEphemeral5mInputTokens,
              ),
              cacheCreationEphemeral1hInputTokens: addNullable(
                prev.cacheCreationEphemeral1hInputTokens,
                entry.cacheCreationEphemeral1hInputTokens,
              ),
              webSearchRequests: prev.webSearchRequests + entry.webSearchRequests,
              costUSD: prev.costUSD + entry.costUSD,
            },
      );
    }
  }
  return { totalCostUSD: record.totalCostUSD, modelUsage: Object.fromEntries(modelUsage) };
}

async function parseFile(path: string, fp: Fingerprinter): Promise<FileSummary> {
  let lines = 0;
  let malformed = 0;
  let truncatedLast = false;
  let syntheticLines = 0;
  let usageMismatch = 0;
  const recordTypes = new Map<string, number>();
  const missing = new Map<string, number>();
  const unknownUsage = new Map<string, number>();
  const iterationTypes = new Map<string, number>();
  const maps: ParseMaps = { missing, unknown: unknownUsage, iterationTypes };

  let firstTs: string | null = null;
  let lastTs: string | null = null;
  let firstCwdBasename: string | null = null;
  let cwdSeen = false;
  let firstGitBranch: string | null = null;
  let version: string | null = null;
  const drafts = new Map<string, Draft>();
  const toolResults: ToolResultEvent[] = [];
  const humanTurns: string[] = [];
  const turnDurationsMs: number[] = [];
  const compactions: string[] = [];
  let costState: CostStateEvent | null = null;
  let order = 0;

  for await (const { bytes, terminated } of readLines(path)) {
    const text = bytes.toString('utf8');
    if (text.trim() === '') continue;
    lines++;
    let record: Obj | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObj(parsed)) record = parsed;
    } catch {
      record = null;
    }
    if (record === null) {
      if (terminated) malformed++;
      else truncatedLast = true;
      continue;
    }

    const type = typeof record.type === 'string' ? record.type : null;
    bump(recordTypes, type === null ? '(none)' : safeStat(type));

    const ts = timestampOf(record);
    if (ts !== null) {
      firstTs ??= ts;
      if (lastTs === null || Date.parse(ts) >= Date.parse(lastTs)) lastTs = ts;
    }
    if (!cwdSeen && typeof record.cwd === 'string' && record.cwd !== '') {
      cwdSeen = true;
      const segments = record.cwd.split(/[/\\]/).filter((s) => s !== '');
      // Shown as the project name in basic and full mode, so filtered like a branch name.
      firstCwdBasename = safeBranch(segments[segments.length - 1]);
    }
    firstGitBranch ??= safeBranch(record.gitBranch);
    if (version === null && typeof record.version === 'string' && record.version !== '') {
      version = safeStat(record.version);
    }

    if (type === 'assistant') {
      const message = isObj(record.message) ? record.message : null;
      const id = message?.id;
      const model = message?.model;
      if (model === '<synthetic>') {
        syntheticLines++;
        continue;
      }
      const idOk = typeof id === 'string' && SAFE_ID.test(id);
      if (!idOk) bump(missing, 'assistant.message.id');
      if (typeof model !== 'string' || model === '') bump(missing, 'assistant.message.model');
      if (message === null || !idOk || typeof id !== 'string' || typeof model !== 'string' || model === '') continue;

      const usageRaw = message.usage;
      let draft = drafts.get(id);
      if (draft === undefined) {
        let usage: TokenCounts | null = null;
        let speed = 'standard';
        let webSearchRequests = 0;
        let usageGaps: UsageGap[] = [];
        if (isObj(usageRaw)) {
          const mapped = mapUsage(usageRaw, maps);
          usage = mapped.tokens;
          usageGaps = mapped.gaps;
          webSearchRequests = mapped.webSearchRequests;
          if (typeof usageRaw.speed === 'string' && usageRaw.speed !== '') speed = safeStat(usageRaw.speed);
        } else {
          bump(missing, 'assistant.message.usage');
        }
        if (ts === null) bump(missing, 'assistant.timestamp');
        draft = {
          response: {
            msgId: id,
            model: safeModel(model),
            ts,
            usage,
            speed,
            webSearchRequests,
            gitBranch: safeBranch(record.gitBranch),
            isSidechain: record.isSidechain === true,
            toolCalls: [],
            usageGaps,
          },
          calls: [],
          firstUsage: canonicalJson(usageRaw),
          toolIds: new Set(),
        };
        drafts.set(id, draft);
      } else if (canonicalJson(usageRaw) !== draft.firstUsage) {
        usageMismatch++;
      }

      const content = message.content;
      if (Array.isArray(content)) {
        const blockIndex = isNum(record.apiBlockIndex) ? record.apiBlockIndex : Number.MAX_SAFE_INTEGER;
        for (const block of content) {
          if (!isObj(block) || block.type !== 'tool_use' || typeof block.name !== 'string') continue;
          const toolUseId = typeof block.id === 'string' && SAFE_ID.test(block.id) ? block.id : '';
          if (toolUseId === '') {
            bump(missing, 'tool_use.id');
          } else {
            if (draft.toolIds.has(toolUseId)) continue;
            draft.toolIds.add(toolUseId);
          }
          draft.calls.push({
            index: blockIndex,
            order: order++,
            call: {
              toolUseId,
              name: SAFE_TOOL.test(block.name) ? block.name : OTHER,
              fingerprint: fp.call(block.name, block.input ?? {}),
            },
          });
        }
      }
    } else if (type === 'user') {
      const message = isObj(record.message) ? record.message : null;
      const content = message?.content;
      let hasResult = false;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObj(block) || block.type !== 'tool_result') continue;
          hasResult = true;
          if (typeof block.tool_use_id !== 'string' || !SAFE_ID.test(block.tool_use_id)) {
            bump(missing, 'tool_result.tool_use_id');
            continue;
          }
          const isError = block.is_error === true;
          toolResults.push({
            toolUseId: block.tool_use_id,
            isError,
            errorFingerprint: isError ? fp.error(errorText(block.content)) : null,
          });
        }
      }
      const humanShape = typeof content === 'string' || (Array.isArray(content) && !hasResult);
      if (humanShape && record.isMeta !== true && record.isCompactSummary !== true) {
        if (ts === null) bump(missing, 'user.timestamp');
        else humanTurns.push(ts);
      }
    } else if (type === 'system') {
      if (record.subtype === 'turn_duration') {
        if (isCount(record.durationMs)) turnDurationsMs.push(record.durationMs);
        else bump(missing, 'system.durationMs');
      } else if (record.subtype === 'compact_boundary') {
        if (ts === null) bump(missing, 'system.timestamp');
        else compactions.push(ts);
      }
    } else if (type === 'cost-state') {
      const state = readCostState(record);
      if (state === null) bump(missing, 'cost-state.totalCostUSD');
      else costState = state;
    }
  }

  const responses: ResponseEvent[] = [];
  for (const draft of drafts.values()) {
    draft.calls.sort((a, b) => a.index - b.index || a.order - b.order);
    draft.response.toolCalls = draft.calls.map((c) => c.call);
    responses.push(draft.response);
  }

  return {
    v: 1,
    firstTs,
    lastTs,
    firstCwdBasename,
    firstGitBranch,
    version,
    responses,
    toolResults,
    humanTurns,
    turnDurationsMs,
    compactions,
    costState,
    stats: {
      lines,
      malformed,
      truncatedLast,
      syntheticLines,
      recordTypes: toRecord(recordTypes),
      missingFields: toRecord(missing),
      unknownUsageKeys: toRecord(unknownUsage),
      usageMismatch,
      iterationTypes: toRecord(iterationTypes),
    },
  };
}

function cleanTitle(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  const cut = Array.from(collapsed).slice(0, TITLE_MAX).join('').trimEnd();
  return cut === '' ? null : cut;
}

async function readTitle(path: string): Promise<string | null> {
  let title: string | null = null;
  for await (const { bytes } of readLines(path)) {
    // Most lines are not titles: test the bytes before decoding the line.
    if (!bytes.includes(AI_TITLE)) continue;
    try {
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      if (isObj(parsed) && parsed.type === 'ai-title' && typeof parsed.aiTitle === 'string') {
        const cleaned = cleanTitle(parsed.aiTitle);
        if (cleaned !== null) title = cleaned;
      }
    } catch {
      // A damaged line is not a title.
    }
  }
  return title;
}

export const claudeCodeAdapter: TranscriptAdapter = {
  name: 'claude-code',
  version: PARSER_VERSION,
  parseFile,
  readTitle,
};
