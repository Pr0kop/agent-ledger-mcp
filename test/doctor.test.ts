import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFixture, type FixtureResult, type FixtureSpec, type SessionSpec } from '../eval/generator.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { buildDoctorReport, formatDoctor, KNOWN_RECORD_PREFIXES, KNOWN_RECORD_TYPES, runCli, type CliIo } from '../src/doctor.js';
import { createMemoryLogger } from '../src/log.js';
import { createMemoryStore, loadLedger } from '../src/ledger.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import { parsePricing } from '../src/pricing.js';
import { loadTable } from './helpers.js';

const seed = loadTable('pricing.json');
const roots: string[] = [];

async function tmp(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agent-ledger-doctor-'));
  roots.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

async function ledgerOf(fixture: FixtureResult) {
  const fp = createFingerprinter(Buffer.alloc(32, 7));
  return loadLedger({
    claudeDir: fixture.claudeDir,
    fp,
    adapter: claudeCodeAdapter,
    store: createMemoryStore(),
    logger: createMemoryLogger(),
  });
}

const opus = (input: number): SessionSpec['main'][number] => ({
  response: { model: 'claude-opus-5-5', usage: { input, output: 0 } },
});

const driftFixture: FixtureSpec = {
  seed: 1201,
  sessions: [
    {
      id: 'sessA',
      project: 'proj-a',
      main: [opus(2250)],
      costState: { totalCostUSD: 0.009, modelUsage: { 'claude-opus-5-5': { inputTokens: 2250, costUSD: 0.009 } } },
    },
    {
      id: 'sessB',
      project: 'proj-b',
      main: [opus(2000)],
      costState: {
        totalCostUSD: 0.01,
        modelUsage: { 'claude-haiku-5-5': { inputTokens: 100, cacheReadInputTokens: 50, costUSD: 0.01 } },
      },
    },
    {
      id: 'sessC',
      project: 'proj-c',
      main: [
        { human: 'string' },
        { malformed: true },
        { malformed: true },
        { unknown: 'weird-new-type' },
        { unknown: 'attachment' },
        { response: { model: 'claude-mystery-9' } },
        { response: { model: 'claude-opus-5-5', usage: null } },
        opus(10),
      ],
    },
  ],
};

async function writeDrift(): Promise<FixtureResult> {
  const root = await tmp();
  const fixture = await writeFixture(root, driftFixture);
  const path = fixture.sessions[2]!.mainPath;
  const extra = {
    type: 'assistant',
    uuid: 'u-extra',
    parentUuid: null,
    sessionId: 'sessC',
    timestamp: '2026-11-01T14:00:00.000Z',
    version: '2.1.318',
    isSidechain: false,
    message: {
      id: 'msg_extra',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: 'x' }],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
        brand_new_tokens: 5,
      },
    },
  };
  await appendFile(path, `${JSON.stringify(extra)}\n{"type":"assistant","mess`);
  return fixture;
}

describe('buildDoctorReport', () => {
  let fixture: FixtureResult;
  let report: ReturnType<typeof buildDoctorReport>;

  beforeAll(async () => {
    fixture = await writeDrift();
    report = buildDoctorReport(await ledgerOf(fixture), seed);
  });

  it('counts transcripts, lines, drift and missing fields', () => {
    expect(report.transcripts).toEqual({
      projects: 3,
      main: 3,
      subagents: 0,
      unreadable: 0,
      projects_dir_missing: false,
      duplicate_session_ids: 0,
    });
    expect(report.lines).toEqual({ total: 23, malformed: 2, truncated_last: 1 });
    expect(report.claude_code_versions).toEqual({ '2.1.318': 3 });
    expect(report.record_types).toEqual({
      assistant: 6,
      user: 1,
      'weird-new-type': 1,
      attachment: 1,
      'last-prompt': 3,
      mode: 3,
      'permission-mode': 3,
      'cost-state': 2,
    });
    expect(report.unknown_record_types).toEqual({ 'weird-new-type': 1 });
    expect(report.unknown_usage_keys).toEqual({ brand_new_tokens: 1 });
    expect(report.missing_fields).toEqual({ 'assistant.message.usage': 1 });
    expect(report.usage_mismatch_lines).toBe(0);
    expect(report.unpriced_in_transcripts).toEqual({ 'claude-mystery-9': 1 });
    expect(report.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('reconciles sessions and checks prices per model', () => {
    expect(report.reconciliation).toEqual({
      sessions: 3,
      with_cost_state: 2,
      ok: 1,
      partial: 1,
      mismatch: 0,
      coverage_min: 0.8,
      coverage_median: 0.9,
      coverage_max: 1,
    });
    expect(report.price_check).toEqual([
      { model: 'claude-haiku-5-5', known: true, verified: false, sessions: 1, ratio: null, note: 'missing price for cache_read' },
      { model: 'claude-opus-5-5', known: true, verified: true, sessions: 1, ratio: 1, note: null },
    ]);
  });

  it('formats one fact per line', () => {
    const lines = formatDoctor(report).split('\n');
    expect(lines).toContain('malformed 2');
    expect(lines).toContain('truncated_last 1');
    expect(lines).toContain('unknown_record_type weird-new-type 1');
    expect(lines).toContain('unknown_usage_key brand_new_tokens 1');
    expect(lines).toContain('coverage_median 0.9');
    expect(lines).toContain('unpriced_in_transcripts claude-mystery-9 1');
    expect(lines.some((l) => l.startsWith('price_check claude-haiku-5-5 ') && l.includes('missing price for cache_read'))).toBe(true);
  });
});

describe('price_check edge cases', () => {
  const table = parsePricing({
    as_of: '2026-12-01',
    source: 'test',
    web_search_per_1000: 10,
    models: {
      'tier-m': { verified: true, input: 1, output: 1, tiers: [{ above_prompt_tokens: 100, input: 9 }] },
      'plain-m': { verified: true, input: 2, output: 2 },
      'cw-m': { verified: true, input: 1, output: 1, cache_write_5m: 2.5 },
      'sp-m': { verified: true, input: 1, output: 1, cache_write_5m: 2, cache_write_1h: 6 },
      'ws-m': { verified: true, input: 1, output: 1 },
    },
  });
  const state = (totalCostUSD: number, usage: Record<string, { inputTokens: number; costUSD: number }>): SessionSpec => ({
    main: [],
    costState: { totalCostUSD, modelUsage: usage },
  });

  it('uses base prices for tiered models, reports unknown models and zero reported cost, sorted by model', async () => {
    const root = await tmp();
    const fixture = await writeFixture(root, {
      seed: 1202,
      sessions: [
        state(0.001, { 'tier-m': { inputTokens: 1000, costUSD: 0.001 } }),
        state(0.002, { 'tier-m': { inputTokens: 1000, costUSD: 0.001 }, 'zzz-unknown': { inputTokens: 5, costUSD: 0.5 } }),
        state(0.5, { 'plain-m': { inputTokens: 1000, costUSD: 0 } }),
      ],
    });
    const r = buildDoctorReport(await ledgerOf(fixture), table);
    expect(r.price_check).toEqual([
      { model: 'plain-m', known: true, verified: true, sessions: 1, ratio: null, note: 'no reported cost' },
      { model: 'tier-m', known: true, verified: true, sessions: 2, ratio: 1, note: 'tiered: base prices used' },
      { model: 'zzz-unknown', known: false, verified: null, sessions: 1, ratio: null, note: 'unknown model' },
    ]);
  });

  it('prices cache creation without a split as 5 minute writes', async () => {
    const root = await tmp();
    const fixture = await writeFixture(root, { seed: 1205, sessions: [{ main: [opus(10)] }] });
    const line = {
      type: 'cost-state',
      totalCostUSD: 1,
      modelUsage: {
        'cw-m': { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 1000, webSearchRequests: 0, costUSD: 0.0025 },
      },
    };
    await appendFile(fixture.sessions[0]!.mainPath, `${JSON.stringify(line)}\n`);
    const r = buildDoctorReport(await ledgerOf(fixture), table);
    expect(r.price_check).toEqual([{ model: 'cw-m', known: true, verified: true, sessions: 1, ratio: 1, note: null }]);
  });

  it('applies the split rule per session: split and split-less sessions of one model add up', async () => {
    const root = await tmp();
    const fixture = await writeFixture(root, {
      seed: 1206,
      sessions: [
        {
          main: [opus(10)],
          costState: {
            totalCostUSD: 1,
            modelUsage: {
              'sp-m': {
                cacheCreationInputTokens: 1000,
                cacheCreationEphemeral5mInputTokens: 400,
                cacheCreationEphemeral1hInputTokens: 600,
                costUSD: 0.0044,
              },
            },
          },
        },
        { main: [opus(10)] },
      ],
    });
    const line = {
      type: 'cost-state',
      totalCostUSD: 1,
      modelUsage: {
        'sp-m': { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 1000, webSearchRequests: 0, costUSD: 0.002 },
      },
    };
    // The second session is the one without split fields (sessions are ordered by id, so find its path).
    await appendFile(fixture.sessions[1]!.mainPath, `${JSON.stringify(line)}\n`);
    const r = buildDoctorReport(await ledgerOf(fixture), table);
    expect(r.price_check).toEqual([{ model: 'sp-m', known: true, verified: true, sessions: 2, ratio: 1, note: null }]);
  });

  it('prices reported web searches as 0 even when the table has a web search price', async () => {
    const root = await tmp();
    const fixture = await writeFixture(root, {
      seed: 1207,
      sessions: [
        {
          main: [opus(10)],
          costState: { totalCostUSD: 1, modelUsage: { 'ws-m': { inputTokens: 1000, webSearchRequests: 5, costUSD: 0.001 } } },
        },
      ],
    });
    const r = buildDoctorReport(await ledgerOf(fixture), table);
    expect(r.price_check).toEqual([{ model: 'ws-m', known: true, verified: true, sessions: 1, ratio: 1, note: null }]);
  });

  it('counts with_cost_state only for sessions with a positive cost-state total', async () => {
    const root = await tmp();
    const fixture = await writeFixture(root, {
      seed: 1208,
      sessions: [
        { main: [opus(10)], costState: { totalCostUSD: 0 } },
        { main: [opus(2500)], costState: { totalCostUSD: 0.01 } },
      ],
    });
    const r = buildDoctorReport(await ledgerOf(fixture), seed);
    expect(r.reconciliation).toEqual({
      sessions: 2, with_cost_state: 1, ok: 1, partial: 0, mismatch: 0,
      coverage_min: 1, coverage_median: 1, coverage_max: 1,
    });
  });

  it('takes the median of an odd and of an even number of coverage values', async () => {
    const root = await tmp();
    const odd = await writeFixture(root, {
      seed: 1203,
      sessions: [2500, 1250, 2000].map((n) => ({
        main: [opus(n)],
        costState: { totalCostUSD: 0.01, modelUsage: {} },
      })),
    });
    const r = buildDoctorReport(await ledgerOf(odd), seed);
    expect(r.reconciliation).toMatchObject({
      sessions: 3, with_cost_state: 3, ok: 1, partial: 2, coverage_min: 0.5, coverage_median: 0.8, coverage_max: 1,
    });
  });

  it('reports empty reconciliation values when no session has cost-state', async () => {
    const root = await tmp();
    const fixture = await writeFixture(root, { seed: 1204, sessions: [{ main: [opus(10)] }] });
    const r = buildDoctorReport(await ledgerOf(fixture), seed);
    expect(r.reconciliation).toEqual({
      sessions: 1, with_cost_state: 0, ok: 0, partial: 0, mismatch: 0,
      coverage_min: null, coverage_median: null, coverage_max: null,
    });
    expect(r.price_check).toEqual([]);
  });
});

describe('subagents and drift in every transcript', () => {
  let r: ReturnType<typeof buildDoctorReport>;

  beforeAll(async () => {
    const root = await tmp();
    const fixture = await writeFixture(root, {
      seed: 1209,
      sessions: [
        {
          id: 'sessE',
          costState: { totalCostUSD: 0.008 },
          main: [opus(1000), { unknown: 'file-history-extra' }],
          subagents: [
            {
              id: 'sub1',
              agentType: 'Explore',
              model: 'claude-opus-5-5',
              steps: [
                opus(1000),
                { response: { model: 'claude-opus-5-5', usage: { input: 10, output: 0 }, speed: 'fast' } },
                { malformed: true },
                { unknown: 'sub-weird' },
              ],
            },
          ],
        },
      ],
    });
    const usage = (tier: string): Record<string, unknown> => ({
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      service_tier: tier,
    });
    const hand = (tier: string): string =>
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-01T14:00:00.000Z',
        version: '2.1.318',
        message: { id: 'msg_mm', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'x' }], usage: usage(tier) },
      });
    await appendFile(fixture.sessions[0]!.mainPath, `${hand('standard')}\n${hand('priority')}\n`);
    r = buildDoctorReport(await ledgerOf(fixture), seed);
  });

  it('counts the subagent transcript lines, types and the usage mismatch', () => {
    expect(r.transcripts).toMatchObject({ main: 1, subagents: 1 });
    expect(r.lines).toEqual({ total: 12, malformed: 1, truncated_last: 0 });
    expect(r.record_types).toEqual({
      assistant: 5,
      'cost-state': 1,
      'file-history-extra': 1,
      'last-prompt': 1,
      mode: 1,
      'permission-mode': 1,
      'sub-weird': 1,
    });
    expect(r.usage_mismatch_lines).toBe(1);
  });

  it('treats file-history- types as known by prefix and others as unknown', () => {
    expect(r.unknown_record_types).toEqual({ 'sub-weird': 1 });
  });

  it('reconciles with the subagent cost and keeps the fast key', () => {
    expect(r.reconciliation).toMatchObject({ sessions: 1, with_cost_state: 1, ok: 1, coverage_max: 1 });
    expect(r.unpriced_in_transcripts).toEqual({ 'claude-opus-5-5 (fast)': 1 });
  });
});

describe('record type lists', () => {
  it('KNOWN_RECORD_TYPES holds the 28 expected entries and the file-history- prefix', () => {
    expect(KNOWN_RECORD_TYPES).toEqual([
      'assistant', 'user', 'system', 'cost-state', 'ai-title', 'attachment', 'api-request', 'api-request-blob',
      'api-request-shape', 'mode', 'permission-mode', 'last-prompt', 'session-owner', 'atis-latch',
      'queue-operation', 'tools-used', 'data-flow-records', 'data-flow-incomplete', 'pr-link', 'agent-name',
      'frame-link', 'fork-context-ref', 'derived-from', 'continued-in', 'artifact-comment-monitor',
      'artifact-autoreact-ledger', 'file-history-snapshot', 'file-history-delta',
    ]);
    expect(KNOWN_RECORD_TYPES).toHaveLength(28);
    expect(KNOWN_RECORD_PREFIXES).toEqual(['file-history-']);
  });
});

describe('runCli', () => {
  async function setup(): Promise<{ io: CliIo; out: string[]; err: string[]; fixture: FixtureResult; root: string }> {
    const fixture = await writeDrift();
    const root = fixture.root;
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      env: {
        AGENT_LEDGER_CLAUDE_DIR: fixture.claudeDir,
        AGENT_LEDGER_CONFIG_DIR: join(root, 'config'),
        AGENT_LEDGER_CACHE_DIR: join(root, 'cache'),
      },
      cwd: join(root, 'cwd'),
      homedir: join(root, 'home'),
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    };
    return { io, out, err, fixture, root };
  }

  it('doctor prints counts and no canary or path', async () => {
    const { io, out, err, fixture, root } = await setup();
    expect(await runCli(['doctor'], io)).toBe(0);
    const text = out.join('');
    expect(text.split('\n')).toContain('malformed 2');
    for (const text2 of [text, err.join('')]) {
      expect(text2).not.toContain(root);
      for (const c of fixture.canaries) expect(text2).not.toContain(c.value);
      for (const s of fixture.sessions) expect(text2).not.toContain(s.id);
    }
    expect(text).not.toContain('proj-a');
  });

  it('doctor --json prints the report', async () => {
    const { io, out, fixture } = await setup();
    expect(await runCli(['doctor', '--json'], io)).toBe(0);
    const text = out.join('');
    const parsed = JSON.parse(text) as { lines: unknown; unknown_record_types: unknown };
    expect(parsed.lines).toEqual({ total: 23, malformed: 2, truncated_last: 1 });
    expect(parsed.unknown_record_types).toEqual({ 'weird-new-type': 1 });
    expect(text).toContain('\n  "version"');
    expect(text).not.toContain(fixture.root);
    for (const c of fixture.canaries) expect(text).not.toContain(c.value);
  });

  it('prints usage with no arguments and with --help, exit 0', async () => {
    const { io, out, err } = await setup();
    expect(await runCli([], io)).toBe(0);
    expect(await runCli(['--help'], io)).toBe(0);
    const text = out.join('');
    expect(text.split('Usage: node dist/cli.js doctor [--json]').length - 1).toBe(2);
    expect(text).toContain('AGENT_LEDGER_CLAUDE_DIR');
    expect(err).toEqual([]);
  });

  it('unknown commands print usage to err and exit 2', async () => {
    const { io, out, err } = await setup();
    expect(await runCli(['bogus'], io)).toBe(2);
    const bad = [['doctor', '--bogus'], ['doctor', '--json', 'x'], ['--json'], ['doctor', '--help']];
    for (const argv of bad) expect(await runCli(argv, io)).toBe(2);
    expect(out).toEqual([]);
    expect(err.join('').split('Usage: node dist/cli.js doctor [--json]').length - 1).toBe(5);
  });

  it('a failure prints only its kind and never a path', async () => {
    const { io, out, err, root } = await setup();
    const blocker = join(root, 'not-a-dir-secretname');
    await writeFile(blocker, 'x');
    const failing: CliIo = { ...io, env: { ...io.env, AGENT_LEDGER_CONFIG_DIR: blocker } };
    expect(await runCli(['doctor'], failing)).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('')).toBe(
      'agent-ledger doctor failed (file system error); details are not printed to protect transcript privacy.\n',
    );
    expect(out.join('') + err.join('')).not.toContain(root);
    expect(out.join('') + err.join('')).not.toContain('secretname');
  });

  it('an unexpected error prints the generic kind', async () => {
    const { io, err } = await setup();
    // A plain Error has no code, so it is not a file system error; its message must stay hidden.
    const broken: CliIo = {
      ...io,
      out: () => {
        throw new Error('boom /private/secret/path');
      },
    };
    expect(await runCli(['doctor'], broken)).toBe(1);
    // The ledger log line (numbers only) precedes the failure sentence.
    expect(err.join('')).toMatch(/^(agent-ledger ledger_loaded \{[^\n]*\}\n)?agent-ledger doctor failed \(unexpected error\); details are not printed to protect transcript privacy\.\n$/);
    expect(err.join('')).not.toContain('secret');
  });
});

