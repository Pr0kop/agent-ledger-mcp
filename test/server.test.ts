import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compareFixture, loopsFixture, subagentsFixture } from '../eval/fixtures.js';
import type { FixtureSpec, SessionSpec, Step, ToolSpec } from '../eval/generator.js';
import { startHarness, type Harness } from '../eval/harness.js';
import { CACHE_FILE } from '../src/cache.js';
import { COST_BASIS } from '../src/cost.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createMemoryLogger } from '../src/log.js';
import type { TranscriptAdapter } from '../src/parser/adapter.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import { W } from '../src/report/common.js';
import { CompareSchema, type CompareResult } from '../src/report/compare.js';
import { DetectLoopsSchema, type DetectLoopsResult } from '../src/report/detect-loops.js';
import { ListSessionsSchema, type ListSessionsResult } from '../src/report/list-sessions.js';
import { SessionCostSchema, type SessionCostResult } from '../src/report/session-cost.js';
import { guardHandler, TOOL_NAMES } from '../src/tools/register.js';
import { E_CURSOR, E_INTERNAL, fail, MAX_RESULT_BYTES, ok } from '../src/tools/result.js';
import { STALE_ENV_WARNING } from '../src/resolve.js';

const LOG_LINE = /^agent-ledger [a-z_]+(?: \{(?:"[a-z_]+":(?:-?\d+(?:\.\d+)?|true|false))(?:,"[a-z_]+":(?:-?\d+(?:\.\d+)?|true|false))*\})?$/;
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const NOT_FOUND = (id: string): string => `No session matches "${id}". Call list_sessions to find session ids.`;
const NO_CURRENT =
  'Could not resolve "current": no session matches CLAUDE_CODE_SESSION_ID and no sessions exist for this working directory. Pass a session id from list_sessions.';

const harnesses: Harness[] = [];
const temps: string[] = [];

afterEach(async () => {
  const open = harnesses.splice(0);
  try {
    for (const h of open) expectCleanLogs(h);
  } finally {
    for (const h of open) await h.close();
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
});

/** Log lines are an event name plus numeric or boolean fields: no path, no canary, no text. */
function expectCleanLogs(h: Harness): void {
  for (const line of h.logs) {
    expect(line).toMatch(LOG_LINE);
    expect(line).not.toContain('/home');
    expect(line).not.toContain(h.dirs.root);
    for (const canary of h.fixture.canaries) expect(line).not.toContain(canary.value);
  }
}

async function start(spec: FixtureSpec, o?: Parameters<typeof startHarness>[1]): Promise<Harness> {
  const h = await startHarness(spec, o);
  harnesses.push(h);
  return h;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-server-'));
  temps.push(dir);
  return dir;
}

/** A successful call: structuredContent equals the text JSON, and the text fits the cap. */
async function okCall<T>(h: Harness, tool: string, args: Record<string, unknown>): Promise<T> {
  const res = await h.call(tool, args);
  expect(res.isError, res.text).toBe(false);
  expect(res.structured).toBeDefined();
  expect(res.text).toBe(JSON.stringify(res.structured));
  expect(Buffer.byteLength(res.text)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
  return res.structured as T;
}

async function errCall(h: Harness, tool: string, args: Record<string, unknown>): Promise<string> {
  const res = await h.call(tool, args);
  expect(res.isError).toBe(true);
  expect(res.structured).toBeUndefined();
  return res.text;
}

const opus = (tools: ToolSpec[] = [], input = 100): Step => ({
  response: { model: 'claude-opus-5-5', usage: { input, output: 10 }, tools },
});

/** n one-response sessions, starting one hour apart, so newest first is the reverse order. */
function manySessions(n: number, seed: number, extra: (i: number) => Partial<SessionSpec> = () => ({})): FixtureSpec {
  return {
    seed,
    sessions: Array.from({ length: n }, (_, i) => ({
      project: 'many',
      toolResultsFile: false,
      main: [opus()],
      ...extra(i),
    })),
  };
}

const MULTIBYTE = ['ż', 'ó', 'ł', '日', '本', '\u{1f600}', 'é', '\u{1f680}'];
/** A title of 120 code points, unique per index, mostly 2 to 4 bytes each in UTF-8. */
function longTitle(i: number): string {
  const tail = Array.from({ length: 116 }, (_, k) => MULTIBYTE[(i + k) % MULTIBYTE.length]!).join('');
  return `${String(i).padStart(3, '0')}-${tail}`;
}
const cut80 = (title: string): string => Array.from(title).slice(0, 80).join('');

function pathError(pathCanary: string): Error {
  return Object.assign(new Error(`EACCES: permission denied, open '/home/${pathCanary}/x'`), { code: 'EACCES' });
}

describe('tool registration', () => {
  it('lists the four tools with input and output schemas and read-only annotations', async () => {
    const h = await start(compareFixture);
    const tools = await h.listTools();
    expect(TOOL_NAMES).toEqual(['list_sessions', 'session_cost', 'detect_loops', 'compare_sessions']);
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());

    type JsonObject = { type: string; properties: Record<string, Record<string, unknown>>; required?: string[] };
    const byName = new Map(tools.map((t) => [t.name, t]));
    const input = (name: string): JsonObject => byName.get(name)?.inputSchema as JsonObject;
    const output = (name: string): JsonObject => byName.get(name)?.outputSchema as JsonObject;
    for (const t of tools) {
      expect(t.annotations).toEqual(ANNOTATIONS);
      expect(input(t.name).type).toBe('object');
      expect(output(t.name).type).toBe('object');
    }

    const keys = (o: JsonObject): string[] => Object.keys(o.properties).sort();
    expect(keys(input('list_sessions'))).toEqual(['branch', 'cursor', 'limit', 'project', 'since', 'sort_by', 'until']);
    expect(keys(input('session_cost'))).toEqual(['include_subagents', 'session_id']);
    expect(keys(input('detect_loops'))).toEqual(['cursor', 'include_subagents', 'min_repeats', 'session_id', 'window']);
    expect(keys(input('compare_sessions'))).toEqual(['a_session_ids', 'b_session_ids']);
    expect(input('session_cost').required).toEqual(['session_id']);
    expect(input('compare_sessions').required).toEqual(['a_session_ids', 'b_session_ids']);

    const list = input('list_sessions').properties;
    expect(list.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 100, default: 20 });
    expect(list.sort_by).toMatchObject({ enum: ['cost', 'start', 'duration'], default: 'start' });
    expect(list.project).toMatchObject({ type: 'string', minLength: 1, maxLength: 200 });
    expect(list.cursor).toMatchObject({ type: 'string', maxLength: 200 });
    const loops = input('detect_loops').properties;
    expect(loops.min_repeats).toMatchObject({ type: 'integer', minimum: 2, maximum: 50, default: 3 });
    expect(loops.window).toMatchObject({ type: 'integer', minimum: 2, maximum: 200, default: 15 });
    expect(loops.include_subagents).toMatchObject({ type: 'boolean', default: true });
    expect(input('session_cost').properties.session_id).toMatchObject({ type: 'string', minLength: 1, maxLength: 100 });
    expect(input('compare_sessions').properties.a_session_ids).toMatchObject({ type: 'array', minItems: 1, maxItems: 20 });

    expect(keys(output('list_sessions'))).toEqual(Object.keys(ListSessionsSchema.shape).sort());
    expect(keys(output('session_cost'))).toEqual(Object.keys(SessionCostSchema.shape).sort());
    expect(keys(output('detect_loops'))).toEqual(Object.keys(DetectLoopsSchema.shape).sort());
    expect(keys(output('compare_sessions'))).toEqual(Object.keys(CompareSchema.shape).sort());
  });

  it('every tool returns structuredContent and the same JSON as text', async () => {
    const h = await start({ seed: 1101, sessions: [...loopsFixture.sessions, ...subagentsFixture.sessions] });
    const list = await okCall<ListSessionsResult>(h, 'list_sessions', {});
    expect(list.rows.map((r) => r.session_id).sort()).toEqual(['loops1', 'subag1']);
    expect(list.cost_basis).toBe(COST_BASIS);

    const cost = await okCall<SessionCostResult>(h, 'session_cost', { session_id: 'subag1' });
    expect(cost.session_id).toBe('subag1');
    expect(cost.subagents.map((s) => s.agent_id).sort()).toEqual(['agent-explore01', 'agent-gp02']);
    expect(cost.cost_basis).toBe(COST_BASIS);

    const loops = await okCall<DetectLoopsResult>(h, 'detect_loops', { session_id: 'loops1' });
    expect(loops.findings.map((f) => f.rule)).toEqual(['R1', 'R3', 'R2']);
    expect(loops.next_cursor).toBeNull();
    expect(loops.truncated_by_size).toBe(false);
    expect(loops.cost_basis).toBe(COST_BASIS);

    const cmp = await okCall<CompareResult>(h, 'compare_sessions', { a_session_ids: ['loops1'], b_session_ids: ['subag1'] });
    expect(cmp.a.session_ids).toEqual(['loops1']);
    expect(cmp.b.session_ids).toEqual(['subag1']);
    expect(cmp.cost_basis).toBe(COST_BASIS);

    // Errors carry only the sentence, without structured content.
    expect(await errCall(h, 'session_cost', { session_id: 'zzzzzz' })).toBe(NOT_FOUND('zzzzzz'));
  });
});

describe('size cap and pagination', () => {
  it('session_cost and compare_sessions shorten a result over the size cap and say so', async () => {
    const long = (prefix: string, length: number): string => `${prefix}${'x'.repeat(length - prefix.length)}`;
    const h = await start({
      seed: 1109,
      sessions: [
        {
          id: long('bigsess', 128),
          main: [opus(Array.from({ length: 10 }, (_, k) => ({ name: long(`tool${k}`, 128) })))],
          subagents: Array.from({ length: 25 }, (_, i) => ({
            id: long(`sub${String(i).padStart(2, '0')}`, 122),
            agentType: 'a'.repeat(64),
            model: 'claude-opus-4-8',
            steps: [opus()],
          })),
        },
        // Each with its own unknown model, so unpriced_models grows with the sessions compared.
        ...Array.from({ length: 40 }, (_, i) => ({
          id: long(`cmp${String(i).padStart(3, '0')}`, 128),
          main: [{ response: { model: long(`claude-unknown-${i}-`, 50), usage: { input: 10, output: 1 } } }],
        })),
      ],
    });
    const cost = await okCall<SessionCostResult>(h, 'session_cost', { session_id: 'bigsess' });
    expect(cost.warnings).toEqual([W.shortened.session_cost(true, false)]);
    expect(cost.subagents.length).toBeLessThan(20);
    expect(cost.subagents_other?.count).toBe(25 - cost.subagents.length);

    const ids = (from: number) => Array.from({ length: 20 }, (_, i) => `cmp${String(from + i).padStart(3, '0')}`);
    const cmp = await okCall<CompareResult>(h, 'compare_sessions', { a_session_ids: ids(0), b_session_ids: ids(20) });
    expect(cmp.warnings).toEqual([W.shortened.compare_sessions(true, true)]);
    expect([cmp.a.sessions, cmp.b.sessions]).toEqual([20, 20]);
    expect(cmp.a.session_ids.length).toBeLessThan(20);
  });

  it('list_sessions in mode full with multibyte titles cuts them to 80 characters and stays within the size cap', async () => {
    const readTitle = vi.fn((path: string) => claudeCodeAdapter.readTitle(path));
    const adapter: TranscriptAdapter = { ...claudeCodeAdapter, readTitle };
    const spec = manySessions(40, 1102, (i) => ({ title: longTitle(i) }));
    const h = await start(spec, { labels: 'full', adapter });
    const expected = new Map(h.fixture.sessions.map((s, i) => [s.id, cut80(longTitle(i))]));
    const sample = cut80(longTitle(0));
    expect(Array.from(sample)).toHaveLength(80);
    expect(Buffer.byteLength(sample)).toBeGreaterThan(2 * 80);

    // Titles are read only for the rows a page can show.
    const small = await okCall<ListSessionsResult>(h, 'list_sessions', { limit: 5 });
    expect(small.rows).toHaveLength(5);
    expect(readTitle).toHaveBeenCalledTimes(5);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: ListSessionsResult = await okCall<ListSessionsResult>(
        h,
        'list_sessions',
        cursor === null ? { limit: 100 } : { limit: 100, cursor },
      );
      if (pages === 0) {
        expect(page.truncated_by_size).toBe(true);
        expect(page.next_cursor).not.toBeNull();
      }
      for (const row of page.rows) {
        expect(row.title).toBe(expected.get(row.session_id));
        seen.push(row.session_id);
      }
      cursor = page.next_cursor;
      pages++;
    } while (cursor !== null && pages < 20);
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(h.fixture.sessions.map((s) => s.id).reverse());
    expect(readTitle).toHaveBeenCalledTimes(40);
  });

  it('list_sessions pages 120 sessions within the size cap', async () => {
    const h = await start(manySessions(120, 1103));
    const newestFirst = h.fixture.sessions.map((s) => s.id).reverse();
    const first = await okCall<ListSessionsResult>(h, 'list_sessions', { limit: 100 });
    expect(first.truncated_by_size).toBe(true);
    expect(first.next_cursor).not.toBeNull();
    expect(first.rows.length).toBeGreaterThan(1);
    expect(first.rows.length).toBeLessThan(100);
    expect(first.totals.sessions).toBe(120);

    const seen = first.rows.map((r) => r.session_id);
    let cursor = first.next_cursor;
    let pages = 1;
    while (cursor !== null && pages < 50) {
      const page = await okCall<ListSessionsResult>(h, 'list_sessions', { limit: 100, cursor });
      expect(page.totals.sessions).toBe(120);
      seen.push(...page.rows.map((r) => r.session_id));
      cursor = page.next_cursor;
      pages++;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual(newestFirst);
    expect(new Set(seen).size).toBe(120);
  });

  it('rejects limit 101 with a sentence naming limit', async () => {
    const h = await start(compareFixture);
    for (const limit of [101, 0, 2.5, '20']) {
      expect(await errCall(h, 'list_sessions', { limit })).toContain('limit must be an integer from 1 to 100');
    }
    // The sentences come from the input schemas; the SDK adds its own prefix and the field path.
    expect(await errCall(h, 'detect_loops', { session_id: 'sess01', min_repeats: 51 })).toContain(
      'Invalid arguments for tool detect_loops: min_repeats must be an integer from 2 to 50',
    );
    expect(await errCall(h, 'detect_loops', { session_id: 'sess01', window: 201 })).toContain(
      'Invalid arguments for tool detect_loops: window must be an integer from 2 to 200',
    );
    const ids = Array.from({ length: 21 }, (_, i) => `sess${String(i).padStart(2, '0')}`);
    expect(await errCall(h, 'compare_sessions', { a_session_ids: ids, b_session_ids: ['sess04'] })).toContain(
      'Invalid arguments for tool compare_sessions: a_session_ids must be a list of 1 to 20 session ids',
    );
    expect(await errCall(h, 'compare_sessions', { a_session_ids: ['sess01'], b_session_ids: [] })).toContain(
      'Invalid arguments for tool compare_sessions: b_session_ids must be a list of 1 to 20 session ids',
    );
    await okCall(h, 'list_sessions', { limit: 100 });
    await okCall(h, 'list_sessions', { limit: 1 });
  });

  it('rejects an invalid cursor with E_CURSOR', async () => {
    const h = await start(compareFixture);
    const all = await okCall<ListSessionsResult>(h, 'list_sessions', {});
    const order = all.rows.map((r) => r.session_id);
    const first = await okCall<ListSessionsResult>(h, 'list_sessions', { limit: 1 });
    const cursor = first.next_cursor;
    expect(cursor).not.toBeNull();
    if (cursor === null) return;

    const second = await okCall<ListSessionsResult>(h, 'list_sessions', { limit: 1, cursor });
    expect(second.rows.map((r) => r.session_id)).toEqual(order.slice(1, 2));
    // A different limit keeps the cursor valid.
    const wider = await okCall<ListSessionsResult>(h, 'list_sessions', { limit: 3, cursor });
    expect(wider.rows.map((r) => r.session_id)).toEqual(order.slice(1, 4));
    expect(wider.next_cursor).toBeNull();

    for (const args of [
      { limit: 1, cursor, sort_by: 'cost' },
      { limit: 1, cursor, project: 'cmp' },
      { limit: 1, cursor, since: '2026-11-01' },
      { cursor: 'garbage' },
      { cursor: `${cursor}x` },
    ]) {
      expect(await errCall(h, 'list_sessions', args)).toBe(E_CURSOR);
    }
    expect(await errCall(h, 'detect_loops', { session_id: 'sess01', cursor })).toBe(E_CURSOR);
  });

  it('session_cost with 60 subagents stays under the cap', async () => {
    const subagents = Array.from({ length: 60 }, (_, i) => ({
      id: `sub${String(i).padStart(2, '0')}`,
      agentType: 'general-purpose',
      model: 'claude-opus-5-5',
      steps: [opus([{ name: 'Read', input: `r${i}` }], 1000 + i * 10)],
    }));
    const spec: FixtureSpec = {
      seed: 1104,
      sessions: [{ id: 'big001', project: 'big', title: longTitle(1), main: [opus([{ name: 'Task' }])], subagents }],
    };
    const h = await start(spec, { labels: 'full' });
    const res = await okCall<SessionCostResult>(h, 'session_cost', { session_id: 'big001' });
    expect(res.title).toBe(cut80(longTitle(1)));
    expect(res.subagents).toHaveLength(20);
    expect(res.subagents[0]?.agent_id).toBe('agent-sub59');
    expect(res.subagents[19]?.agent_id).toBe('agent-sub40');
    expect(res.subagents_other?.count).toBe(40);
    expect(res.subagents_other?.responses).toBe(40);
  });

  it('detect_loops pages 200 findings within the cap', async () => {
    const triples = (n: number): Step[] =>
      Array.from({ length: n }, (_, i) => [0, 1, 2].map(() => opus([{ name: 'Read', input: `k${i}` }]))).flat();
    const spec: FixtureSpec = {
      seed: 1105,
      sessions: [
        { id: 'loop200', project: 'loops', toolResultsFile: false, main: triples(200) },
        { id: 'loop201', project: 'loops', toolResultsFile: false, main: triples(60) },
      ],
    };
    const h = await start(spec);
    const firsts: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let firstCursor: string | null = null;
    let firstLength = 0;
    do {
      const page: DetectLoopsResult = await okCall<DetectLoopsResult>(
        h,
        'detect_loops',
        cursor === null ? { session_id: 'loop200' } : { session_id: 'loop200', cursor },
      );
      expect(page.findings_total).toBe(200);
      expect(page.findings.length).toBeGreaterThan(0);
      expect(page.findings.length).toBeLessThanOrEqual(50);
      firsts.push(...page.findings.map((f) => f.first));
      cursor = page.next_cursor;
      if (pages === 0) {
        firstCursor = cursor;
        firstLength = page.findings.length;
      }
      pages++;
    } while (cursor !== null && pages < 20);
    expect(pages).toBeGreaterThanOrEqual(4);
    expect(firsts).toEqual(Array.from({ length: 200 }, (_, i) => i * 3));
    expect(firstCursor).not.toBeNull();
    if (firstCursor === null) return;

    // The cursor is bound to the resolved session and the loop parameters, not to the id as typed.
    const again = await okCall<DetectLoopsResult>(h, 'detect_loops', { session_id: 'LOOP200', cursor: firstCursor });
    expect(again.findings.map((f) => f.first)).toEqual(firsts.slice(firstLength, firstLength + again.findings.length));
    expect(await errCall(h, 'detect_loops', { session_id: 'loop201', cursor: firstCursor })).toBe(E_CURSOR);
    expect(await errCall(h, 'detect_loops', { session_id: 'loop200', cursor: firstCursor, min_repeats: 2 })).toBe(
      E_CURSOR,
    );
    expect(
      await errCall(h, 'detect_loops', { session_id: 'loop200', cursor: firstCursor, include_subagents: false }),
    ).toBe(E_CURSOR);
  });
});

describe('session ids', () => {
  it('returns the exact id error sentences', async () => {
    const spec: FixtureSpec = {
      seed: 1106,
      sessions: ['abcdef01', 'abcdef02', 'xyz123'].map((id) => ({ id, project: 'ids', main: [opus()] })),
    };
    const h = await start(spec);
    const tooShort = 'Session id "abcde" is too short: use at least 6 characters of the id, or "current".';
    const ambiguous = 'Session id "abcdef" matches 2 sessions (abcdef01, abcdef02): use a longer prefix.';
    expect(await errCall(h, 'session_cost', { session_id: 'abcde' })).toBe(tooShort);
    expect(await errCall(h, 'session_cost', { session_id: 'zzzzzz' })).toBe(NOT_FOUND('zzzzzz'));
    expect(await errCall(h, 'session_cost', { session_id: 'abcdef' })).toBe(ambiguous);
    expect(await errCall(h, 'detect_loops', { session_id: 'abcdef' })).toBe(ambiguous);
    expect(await errCall(h, 'detect_loops', { session_id: 'zzzzzz' })).toBe(NOT_FOUND('zzzzzz'));
    expect(await errCall(h, 'compare_sessions', { a_session_ids: ['xyz123'], b_session_ids: ['abcde'] })).toBe(tooShort);

    const exact = await okCall<SessionCostResult>(h, 'session_cost', { session_id: 'ABCDEF01' });
    expect(exact.session_id).toBe('abcdef01');
    expect(exact.resolved).toBeNull();
  });

  it('resolves current by env and by the cwd project', async () => {
    const byEnv = await start(compareFixture, { sessionIdEnv: 'sess02' });
    const viaEnv = { input: 'current', session_id: 'sess02', method: 'env' };
    const cost = await okCall<SessionCostResult>(byEnv, 'session_cost', { session_id: 'current' });
    expect(cost.session_id).toBe('sess02');
    expect(cost.resolved).toEqual(viaEnv);
    const loops = await okCall<DetectLoopsResult>(byEnv, 'detect_loops', { session_id: 'current' });
    expect(loops.resolved).toEqual(viaEnv);
    const cmp = await okCall<CompareResult>(byEnv, 'compare_sessions', {
      a_session_ids: ['current', 'current'],
      b_session_ids: ['sess03'],
    });
    expect(cmp.a.session_ids).toEqual(['sess02']);
    expect(cmp.resolved).toEqual([viaEnv]);
    // sess03 and sess04 of the same project were written later, so the warning is added.
    expect(cost.warnings).toContain(STALE_ENV_WARNING);
    expect(loops.warnings).toContain(STALE_ENV_WARNING);
    expect(cmp.warnings.filter((w) => w === STALE_ENV_WARNING)).toHaveLength(1);
    const newest = await start(compareFixture, { sessionIdEnv: 'sess04' });
    const fresh = await okCall<SessionCostResult>(newest, 'session_cost', { session_id: 'current' });
    expect(fresh.warnings).not.toContain(STALE_ENV_WARNING);
    const explicit = await okCall<SessionCostResult>(byEnv, 'session_cost', { session_id: 'sess02' });
    expect(explicit.warnings).not.toContain(STALE_ENV_WARNING);

    const cwd = byEnv.fixture.sessions[0]?.cwd ?? '';
    expect(cwd).not.toBe('');
    const byCwd = await start(compareFixture, { sessionIdEnv: 'nosuchsession', cwd });
    const latest = await okCall<SessionCostResult>(byCwd, 'session_cost', { session_id: 'current' });
    expect(latest.session_id).toBe('sess04');
    expect(latest.resolved).toEqual({ input: 'current', session_id: 'sess04', method: 'latest_in_project' });

    const neither = await start(compareFixture);
    expect(await errCall(neither, 'session_cost', { session_id: 'current' })).toBe(NO_CURRENT);
  });

  it('logs the count of relative path variables it ignored', async () => {
    const h = await start(compareFixture, { configPatch: { relativePathsIgnored: 2 } });
    expect(h.logs).toContain('agent-ledger relative_path_ignored {"count":2}');
    const quiet = await start(compareFixture);
    expect(quiet.logs.filter((l) => l.includes('relative_path_ignored'))).toEqual([]);
  });

  it('rejects a session on both compare sides and a window below min_repeats', async () => {
    const h = await start(compareFixture, { sessionIdEnv: 'sess01' });
    const both = 'Session sess01 is in both a_session_ids and b_session_ids: each session can be on one side only.';
    const compare = (a: string[], b: string[]) => errCall(h, 'compare_sessions', { a_session_ids: a, b_session_ids: b });
    // The sentence names the resolved id, never the id as typed on either side.
    expect(await compare(['sess01', 'sess02'], ['SESS01'])).toBe(both);
    expect(await compare(['sess02', 'SESS01'], ['sess01'])).toBe(both);
    expect(await compare(['sess01'], ['current'])).toBe(both);
    expect(await compare(['current'], ['sess03', 'SESS01'])).toBe(both);
    // Every id is resolved before sides are compared.
    expect(await compare(['sess01'], ['sess01', 'zzzzzz'])).toBe(NOT_FOUND('zzzzzz'));

    const deduped = await okCall<CompareResult>(h, 'compare_sessions', {
      a_session_ids: ['current', 'sess01', 'SESS01', 'current'],
      b_session_ids: ['sess03', 'sess04', 'sess03'],
    });
    expect(deduped.a.session_ids).toEqual(['sess01']);
    expect(deduped.a.sessions).toBe(1);
    expect(deduped.b.session_ids).toEqual(['sess03', 'sess04']);
    expect(deduped.resolved).toEqual([{ input: 'current', session_id: 'sess01', method: 'env' }]);

    expect(await errCall(h, 'detect_loops', { session_id: 'sess01', min_repeats: 5, window: 4 })).toBe(
      'window (4) must be at least min_repeats (5).',
    );
    expect(await errCall(h, 'detect_loops', { session_id: 'sess01', min_repeats: 20 })).toBe(
      'window (15) must be at least min_repeats (20).',
    );
    const equal = await okCall<DetectLoopsResult>(h, 'detect_loops', { session_id: 'sess01', min_repeats: 5, window: 5 });
    expect(equal.params).toEqual({ min_repeats: 5, window: 5, include_subagents: true });
  });
});

describe('failures and logs', () => {
  // Root ignores file modes, so the dir would not be read-only for it.
  it.skipIf(process.getuid?.() === 0)('starts with a config dir it cannot write that holds a valid salt, and uses that salt', async () => {
    const dir = join(tempDir(), 'ro-config');
    mkdirSync(dir);
    const salt = Buffer.alloc(32, 0xcd);
    writeFileSync(join(dir, 'salt'), `${salt.toString('hex')}\n`, { mode: 0o600 });
    chmodSync(dir, 0o500);
    try {
      const h = await start(compareFixture, { configPatch: { configDir: dir } });
      const res = await okCall<ListSessionsResult>(h, 'list_sessions', {});
      expect(res.totals.sessions).toBe(h.fixture.sessions.length);
      const cache = JSON.parse(readFileSync(join(h.dirs.cacheDir, CACHE_FILE), 'utf8')) as { salt_id: string };
      expect(cache.salt_id).toBe(createFingerprinter(salt).saltId);
      expect(h.logs).not.toContain('agent-ledger salt_replaced');
      // Nothing was written to the dir and its mode was not changed.
      expect(statSync(dir).mode & 0o777).toBe(0o500);
      expect(readdirSync(dir)).toEqual(['salt']);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('fresh install returns empty rows, zero totals and a warning', async () => {
    const empty = tempDir();
    const h = await start({ seed: 1107, sessions: [] }, { configPatch: { claudeDir: empty } });
    const res = await okCall<ListSessionsResult>(h, 'list_sessions', {});
    expect(res.rows).toEqual([]);
    expect(res.totals).toEqual({
      sessions: 0,
      cost_usd: 0,
      cost_complete: true,
      unpriced_models: [],
      tokens: { input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 },
      cache_hit_rate: null,
      subagent_share: null,
    });
    expect(res.warnings).toEqual([W.noData]);
    expect(res.next_cursor).toBeNull();
    expect(res.truncated_by_size).toBe(false);
    expect(await errCall(h, 'session_cost', { session_id: 'abcdef' })).toBe(NOT_FOUND('abcdef'));
    expect(await errCall(h, 'session_cost', { session_id: 'current' })).toBe(NO_CURRENT);
    expect(await errCall(h, 'detect_loops', { session_id: 'current' })).toBe(NO_CURRENT);
  });

  it('an internal error with a path in its message returns E_INTERNAL and logs no text', async () => {
    const pathCanary = 'cnrypathzqxwvutsrp';
    const logger = createMemoryLogger();
    const rejecting = guardHandler(logger, () => Promise.reject(pathError(pathCanary)));
    expect(await rejecting({})).toEqual({ content: [{ type: 'text', text: E_INTERNAL }], isError: true });
    expect(logger.lines).toEqual(['agent-ledger tool_failed {"fs_error":true}']);

    const throwing = guardHandler(logger, () => {
      throw new Error(`unexpected state at /home/${pathCanary}/y`);
    });
    expect(await throwing({})).toEqual(fail(E_INTERNAL));
    const notAnError = guardHandler(logger, () => {
      throw `/home/${pathCanary}/z` as unknown as Error;
    });
    expect(await notAnError({})).toEqual(fail(E_INTERNAL));
    const numericCode = guardHandler(logger, () => Promise.reject(Object.assign(new Error('x'), { code: 13 })));
    expect(await numericCode({})).toEqual(fail(E_INTERNAL));
    expect(logger.lines).toEqual([
      'agent-ledger tool_failed {"fs_error":true}',
      'agent-ledger tool_failed {"fs_error":false}',
      'agent-ledger tool_failed {"fs_error":false}',
      'agent-ledger tool_failed {"fs_error":false}',
    ]);
    const text = logger.lines.join('\n');
    expect(text).not.toContain(pathCanary);
    expect(text).not.toContain('/home');

    const passing = guardHandler(logger, (args: { n: number }) => Promise.resolve(ok({ n: args.n })));
    expect(await passing({ n: 2 })).toEqual(ok({ n: 2 }));
    expect(logger.lines).toHaveLength(4);
  });

  it('every tool turns an unexpected exception into E_INTERNAL without its text', async () => {
    const pathCanary = 'cnrypathmnbvcxzlkj';
    const adapter: TranscriptAdapter = {
      ...claudeCodeAdapter,
      async parseFile(path, fp) {
        const summary = await claudeCodeAdapter.parseFile(path, fp);
        return Object.defineProperty({ ...summary }, 'responses', {
          get() {
            throw pathError(pathCanary);
          },
        });
      },
    };
    const h = await start(compareFixture, { adapter });
    expect(await errCall(h, 'list_sessions', {})).toBe(E_INTERNAL);
    expect(await errCall(h, 'session_cost', { session_id: 'sess01' })).toBe(E_INTERNAL);
    expect(await errCall(h, 'detect_loops', { session_id: 'sess01' })).toBe(E_INTERNAL);
    expect(await errCall(h, 'compare_sessions', { a_session_ids: ['sess01'], b_session_ids: ['sess02'] })).toBe(
      E_INTERNAL,
    );
    expect(h.logs.filter((l) => l.startsWith('agent-ledger tool_failed'))).toEqual(
      Array.from({ length: 4 }, () => 'agent-ledger tool_failed {"fs_error":true}'),
    );
    const text = h.logs.join('\n');
    expect(text).not.toContain(pathCanary);
    expect(text).not.toContain('/home');
  });

  it('keeps a failed title read out of results and logs in mode full', async () => {
    const pathCanary = 'cnrypathpoiuytrewq';
    const adapter: TranscriptAdapter = {
      ...claudeCodeAdapter,
      readTitle: () => Promise.reject(pathError(pathCanary)),
    };
    const spec: FixtureSpec = { seed: 1108, sessions: [{ id: 'title1', project: 'titles', title: true, main: [opus()] }] };
    const h = await start(spec, { labels: 'full', adapter });
    const cost = await okCall<SessionCostResult>(h, 'session_cost', { session_id: 'title1' });
    expect(cost.title).toBeNull();
    const list = await okCall<ListSessionsResult>(h, 'list_sessions', {});
    expect(list.rows.map((r) => r.title)).toEqual([null]);
    const text = h.logs.join('\n');
    expect(text).not.toContain(pathCanary);
    expect(text).not.toContain('/home');
    expect(text).not.toContain('tool_failed');
  });

  it('never reads or returns titles outside mode full', async () => {
    const title = 'TITLECANARYqwzxmnbv session title';
    for (const labels of ['basic', 'none'] as const) {
      const readTitle = vi.fn((path: string) => claudeCodeAdapter.readTitle(path));
      const adapter: TranscriptAdapter = { ...claudeCodeAdapter, readTitle };
      const spec: FixtureSpec = { seed: 1110, sessions: [{ id: 'titled1', project: 'titles', title, main: [opus()] }] };
      const h = await start(spec, { labels, adapter });

      const list = await h.call('list_sessions', {});
      expect(list.isError).toBe(false);
      const rows = (list.structured as ListSessionsResult).rows;
      expect(rows.map((r) => r.session_id)).toEqual(['titled1']);
      expect(rows[0]?.title).toBeUndefined();
      expect(list.text).not.toContain('TITLECANARY');

      const cost = await h.call('session_cost', { session_id: 'titled1' });
      expect(cost.isError).toBe(false);
      expect((cost.structured as SessionCostResult).title).toBeUndefined();
      expect(cost.text).not.toContain('TITLECANARY');

      expect(readTitle).not.toHaveBeenCalled();
    }
  });

  it('logs invalid_labels_setting when labels fell back to none', async () => {
    const h = await start(compareFixture, { configPatch: { labels: 'none', labelsInvalid: true } });
    expect(h.logs).toContain('agent-ledger invalid_labels_setting');
    const res = await okCall<ListSessionsResult>(h, 'list_sessions', {});
    for (const row of res.rows) expect(row.project).toMatch(/^p-[0-9a-f]{12}$/);

    const valid = await start(compareFixture, { configPatch: { labels: 'none' } });
    expect(valid.logs).not.toContain('agent-ledger invalid_labels_setting');
  });

  it('logs pricing_override_invalid and warns when the override file is invalid', async () => {
    const dir = tempDir();
    const overridePath = join(dir, 'pricing.json');
    writeFileSync(overridePath, '{ not json');
    const h = await start(compareFixture, { configPatch: { pricingOverridePath: overridePath } });
    expect(h.logs).toContain('agent-ledger pricing_override_invalid');
    const res = await okCall<ListSessionsResult>(h, 'list_sessions', {});
    expect(res.warnings).toContain(W.overrideInvalid);
  });
});

describe('performance', () => {
  it('answers a warm list_sessions over 250 transcripts in under 2 s', async () => {
    const spec: FixtureSpec = {
      seed: 1109,
      sessions: Array.from({ length: 50 }, (_, i) => ({
        project: `perf${i % 5}`,
        toolResultsFile: false,
        main: Array.from({ length: 20 }, (_, j) => opus([{ name: 'Read', input: `m${j % 7}` }])),
        subagents: Array.from({ length: 4 }, (_, k) => ({
          id: `s${i}x${k}`,
          agentType: 'Explore',
          model: 'claude-sonnet-5-5',
          steps: Array.from({ length: 20 }, (_, j) => ({
            response: {
              model: 'claude-sonnet-5-5',
              usage: { input: 100, output: 10, cache_read: 500 },
              tools: [{ name: 'Grep', input: `g${j % 3}` }],
            },
          })),
        })),
      })),
    };
    const h = await start(spec);
    const cold = await okCall<ListSessionsResult>(h, 'list_sessions', { limit: 100 });
    expect(cold.totals.sessions).toBe(50);

    const t0 = performance.now();
    const warm = await okCall<ListSessionsResult>(h, 'list_sessions', { limit: 100 });
    const elapsed = performance.now() - t0;
    expect(warm).toEqual(cold);
    // Shared CI runners are slower than a developer machine, so the bound is relaxed there.
    const bound = process.env.CI ? 5000 : 2000;
    expect(elapsed).toBeLessThan(bound);
  });
});
