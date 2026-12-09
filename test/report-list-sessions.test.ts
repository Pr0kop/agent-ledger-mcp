import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { branchesFixture, coverageFixture } from '../eval/fixtures.js';
import { writeFixture, type FixtureSpec, type SessionSpec, type Step } from '../eval/generator.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { branchLabel, projectLabel } from '../src/labels.js';
import { createMemoryStore, loadLedger, type Ledger } from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import { W, type ReportContext } from '../src/report/common.js';
import {
  buildListSessions,
  E_DATE,
  ListSessionsSchema,
  parseDateBound,
  type ListParams,
  type ListRow,
} from '../src/report/list-sessions.js';
import { COST_BASIS } from '../src/cost.js';
import type { LabelMode } from '../src/types.js';
import { loadTable } from './helpers.js';

const table = loadTable('eval/pricing.eval.json');
const fp = createFingerprinter(Buffer.alloc(32, 1));
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ctx = (labels: LabelMode = 'basic'): ReportContext => ({ pricing: table, labels, fp, overrideInvalid: false });

async function load(spec: FixtureSpec): Promise<Ledger> {
  const root = mkdtempSync(join(tmpdir(), 'agent-ledger-list-'));
  roots.push(root);
  const fixture = await writeFixture(root, spec);
  return loadLedger({
    claudeDir: fixture.claudeDir,
    fp,
    adapter: claudeCodeAdapter,
    store: createMemoryStore(),
    logger: createMemoryLogger(),
  });
}

const params = (over: Partial<ListParams> = {}): ListParams => ({ sortBy: 'start', ...over });
function ok(ledger: Ledger, over: Partial<ListParams> = {}, labels: LabelMode = 'basic') {
  const res = buildListSessions(ledger, params(over), ctx(labels));
  if (!res.ok) throw new Error(`unexpected error: ${res.error}`);
  return res;
}
const ids = (rows: ListRow[]): string[] => rows.map((r) => r.session_id);
const resp = (input: number, output = 0, model = 'claude-opus-5-5'): Step => ({
  response: { model, usage: { input, output }, tools: [] },
});

describe('parseDateBound', () => {
  it('reads a date-only value as a UTC day, and an until day as the next midnight', () => {
    expect(parseDateBound('2026-12-01', 'since')).toBe(Date.UTC(2026, 11, 1));
    expect(parseDateBound('2026-12-01', 'until')).toBe(Date.UTC(2026, 11, 2));
    expect(parseDateBound('2026-12-31', 'until')).toBe(Date.UTC(2027, 0, 1));
    expect(parseDateBound('2028-02-29', 'since')).toBe(Date.UTC(2028, 1, 29));
  });
  it('reads a date-time with Z or an offset as that instant, for both kinds', () => {
    expect(parseDateBound('2026-12-01T10:00:00Z', 'since')).toBe(Date.UTC(2026, 11, 1, 10));
    expect(parseDateBound('2026-12-01T10:00:00Z', 'until')).toBe(Date.UTC(2026, 11, 1, 10));
    expect(parseDateBound('2026-12-01T10:00:00+02:00', 'since')).toBe(Date.UTC(2026, 11, 1, 8));
    expect(parseDateBound('2026-12-01T10:00-05:30', 'until')).toBe(Date.UTC(2026, 11, 1, 15, 30));
    expect(parseDateBound('2026-12-01T10:00:00.250Z', 'since')).toBe(Date.UTC(2026, 11, 1, 10, 0, 0, 250));
  });
  it.each([
    '',
    'yesterday',
    '2026-12',
    '2026-13-01',
    '2026-02-30',
    '2027-02-29',
    '2026-12-01T10:00',
    '2026-12-01T10:00:00',
    '2026-12-01 10:00:00Z',
    '2026-12-01T25:00:00Z',
    '2026-02-30T10:00:00Z',
    '12/01/2026',
    '2026-12-01T10:00:00+0200',
    ' 2026-12-01',
    '2026-12-01\n',
  ])('rejects %j', (value) => {
    expect(parseDateBound(value, 'since')).toBeNull();
    expect(parseDateBound(value, 'until')).toBeNull();
  });
});

describe('buildListSessions', () => {
  it('totals the whole matched set, newest first', async () => {
    const res = ok(await load(branchesFixture));
    expect(ids(res.rows)).toEqual(['ccccc3', 'bbbbb2', 'aaaaa1']);
    expect(res.totals).toMatchObject({ sessions: 3, cost_usd: 0.017, cost_complete: true, unpriced_models: [] });
    expect(res.totals.tokens).toEqual({ input: 3750, output: 100, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
    expect(res.totals.cache_hit_rate).toBe(0);
    expect(res.totals.subagent_share).toBe(0);
    expect(res.rows[1]).toMatchObject({
      session_id: 'bbbbb2',
      project: 'alpha',
      branch: 'feat-x',
      branch_count: 1,
      start: '2026-11-02T10:00:00.000Z',
      models: ['claude-opus-5-5'],
      cost_usd: 0.002,
      cost_complete: true,
      coverage_status: 'none',
      subagents: 0,
      loop_findings: 0,
    });
    expect(res.rows[2]).toMatchObject({ session_id: 'aaaaa1', branch: 'main', branch_count: 2, cost_usd: 0.014 });
    expect(res.rows[0]).not.toHaveProperty('title');
    expect(res.warnings).toEqual([]);
  });

  it('counts only responses on the filtered branch', async () => {
    const ledger = await load(branchesFixture);
    const feat = ok(ledger, { branch: 'feat-x' });
    expect(feat.totals).toMatchObject({ sessions: 2, cost_usd: 0.012 });
    const byId = new Map(feat.rows.map((r) => [r.session_id, r]));
    expect(byId.get('aaaaa1')).toMatchObject({ cost_usd: 0.014, branch_cost_usd: 0.01 });
    expect(byId.get('bbbbb2')).toMatchObject({ cost_usd: 0.002, branch_cost_usd: 0.002 });
    const main = ok(ledger, { branch: 'main' });
    expect(main.totals).toMatchObject({ sessions: 2, cost_usd: 0.005 });
    expect(ids(main.rows)).toEqual(['ccccc3', 'aaaaa1']);
    expect(ok(ledger).rows.every((r) => !('branch_cost_usd' in r))).toBe(true);
  });

  it('matches a branch by its label in mode none, and never echoes the filter', async () => {
    const ledger = await load(branchesFixture);
    const label = branchLabel('feat-x', 'none', fp);
    expect(label).toMatch(/^b-/);
    const res = ok(ledger, { branch: label ?? '' }, 'none');
    expect(res.totals).toMatchObject({ sessions: 2, cost_usd: 0.012 });
    expect(res.rows.map((r) => r.branch)).toContain(label);
    const miss = ok(ledger, { branch: 'zz-secret-branch', project: 'zz-secret-project' });
    expect(miss.rows).toEqual([]);
    expect(miss.totals.sessions).toBe(0);
    expect(JSON.stringify(miss)).not.toContain('zz-secret');
  });

  it('sorts by branch cost under a branch filter', async () => {
    const ledger = await load(branchesFixture);
    expect(ids(ok(ledger, { sortBy: 'cost', branch: 'feat-x' }).rows)).toEqual(['aaaaa1', 'bbbbb2']);
    // Whole-session costs: P 0.014, R 0.001, Q 0.002; on branch main P is 0.004 and R 0.001.
    expect(ids(ok(ledger, { sortBy: 'cost' }).rows)).toEqual(['aaaaa1', 'bbbbb2', 'ccccc3']);
    expect(ids(ok(ledger, { sortBy: 'cost', branch: 'main' }).rows)).toEqual(['aaaaa1', 'ccccc3']);
  });

  it('sorts by the branch cost even when it orders sessions differently from the whole cost', async () => {
    const on = (branch: string, input: number): Step => ({
      response: { model: 'claude-opus-5-5', usage: { input, output: 0 }, tools: [], branch },
    });
    const ledger = await load({
      seed: 835,
      sessions: [
        { id: 'sx', project: 'br', start: '2026-11-01T10:00:00.000Z', main: [on('main', 5000), on('feat-x', 250)] },
        { id: 'sy', project: 'br', start: '2026-11-02T10:00:00.000Z', main: [on('feat-x', 500)] },
      ],
    });
    // Whole cost: sx 0.021, sy 0.002. On feat-x: sx 0.001, sy 0.002.
    const res = ok(ledger, { sortBy: 'cost', branch: 'feat-x' });
    expect(res.rows.map((r) => [r.session_id, r.cost_usd, r.branch_cost_usd])).toEqual([
      ['sy', 0.002, 0.002],
      ['sx', 0.021, 0.001],
    ]);
    expect(ids(ok(ledger, { sortBy: 'cost' }).rows)).toEqual(['sx', 'sy']);
  });

  it('matches a branch through subagent responses and sums only the matching ones', async () => {
    const on = (branch: string, input: number): Step => ({
      response: { model: 'claude-opus-5-5', usage: { input, output: 0 }, tools: [], branch },
    });
    const ledger = await load({
      seed: 836,
      sessions: [
        {
          id: 'ssub',
          project: 'br',
          start: '2026-11-01T10:00:00.000Z',
          main: [on('main', 1000)],
          subagents: [
            { id: 'one', agentType: 'Explore', model: 'claude-opus-5-5', steps: [on('feat-x', 2000), on('main', 500)] },
          ],
        },
        { id: 'tmain', project: 'br', start: '2026-11-02T10:00:00.000Z', main: [on('feat-x', 1000)] },
      ],
    });
    const res = ok(ledger, { branch: 'feat-x' });
    const byId = new Map(res.rows.map((r) => [r.session_id, r]));
    // ssub: main 0.004 on main, subagent 0.008 on feat-x and 0.002 on main.
    expect(byId.get('ssub')).toMatchObject({ cost_usd: 0.014, branch_cost_usd: 0.008, subagents: 1 });
    expect(byId.get('tmain')).toMatchObject({ cost_usd: 0.004, branch_cost_usd: 0.004 });
    expect(res.totals).toMatchObject({ sessions: 2, cost_usd: 0.012, subagent_share: 0.6667 });
    const main = ok(ledger, { branch: 'main' });
    expect(main.totals).toMatchObject({ sessions: 1, cost_usd: 0.006, subagent_share: 0.3333 });
  });

  it('filters by project name or none-mode label', async () => {
    const ledger = await load(branchesFixture);
    const plain = ok(ledger, { project: 'alpha' });
    expect(ids(plain.rows)).toEqual(['bbbbb2', 'aaaaa1']);
    expect(plain.totals).toMatchObject({ sessions: 2, cost_usd: 0.016 });
    const label = projectLabel('alpha', 'none', fp) ?? '';
    const none = ok(ledger, { project: label }, 'none');
    expect(none.totals).toMatchObject({ sessions: 2, cost_usd: 0.016 });
    expect(none.rows.map((r) => r.project)).toEqual([label, label]);
  });

  it('applies since and until as UTC days', async () => {
    const ledger = await load(branchesFixture);
    expect(ids(ok(ledger, { since: '2026-11-02', until: '2026-11-02' }).rows)).toEqual(['bbbbb2']);
    expect(ids(ok(ledger, { since: '2026-11-02' }).rows)).toEqual(['ccccc3', 'bbbbb2']);
    expect(ids(ok(ledger, { until: '2026-11-02' }).rows)).toEqual(['bbbbb2', 'aaaaa1']);
    expect(ok(ledger, { since: '2026-11-02', until: '2026-11-02' }).totals).toMatchObject({ sessions: 1, cost_usd: 0.002 });
  });

  it('includes a start equal to since and excludes one equal to until', async () => {
    const ledger = await load(branchesFixture); // Q starts 2026-11-02T10:00:00Z exactly
    const at = '2026-11-02T10:00:00Z';
    expect(ids(ok(ledger, { since: at }).rows)).toEqual(['ccccc3', 'bbbbb2']);
    expect(ids(ok(ledger, { until: at }).rows)).toEqual(['aaaaa1']);
    expect(ids(ok(ledger, { since: at, until: '2026-11-02T10:00:00.001Z' }).rows)).toEqual(['bbbbb2']);
    expect(ids(ok(ledger, { since: '2026-11-02T10:00:00.001Z' }).rows)).toEqual(['ccccc3']);
  });

  it('honours an offset in a date-time bound', async () => {
    const ledger = await load(branchesFixture);
    // 12:00+02:00 is exactly 10:00Z, the start of Q.
    expect(ids(ok(ledger, { since: '2026-11-02T12:00:00+02:00' }).rows)).toEqual(['ccccc3', 'bbbbb2']);
    expect(ids(ok(ledger, { until: '2026-11-02T12:00:00+02:00' }).rows)).toEqual(['aaaaa1']);
    // 06:00-05:00 is 11:00Z, so Q is inside; an implementation that ignored the offset would drop it.
    expect(ids(ok(ledger, { until: '2026-11-02T06:00:00-05:00' }).rows)).toEqual(['bbbbb2', 'aaaaa1']);
    expect(ids(ok(ledger, { since: '2026-11-02T11:30:00+02:00' }).rows)).toEqual(['ccccc3', 'bbbbb2']);
    expect(ids(ok(ledger, { since: '2026-11-02T12:30:00+02:00' }).rows)).toEqual(['ccccc3']);
  });

  it('rejects an invalid date with E_DATE and echoes nothing', async () => {
    const ledger = await load(branchesFixture);
    for (const over of [
      { since: 'last-tuesday-secret' },
      { until: '2026-02-30' },
      { since: '2026-12-01T10:00' },
      { until: '' },
    ]) {
      const res = buildListSessions(ledger, params(over), ctx());
      expect(res).toEqual({ ok: false, error: E_DATE });
    }
    expect(E_DATE).toBe('since and until must be ISO dates such as 2026-12-01 or 2026-12-01T10:00:00Z.');
  });

  it('drops sessions without a start when a date bound is given', async () => {
    const ledger = await load({
      seed: 830,
      sessions: [
        { id: 'empty1', project: 'e', headRecords: false, main: [] },
        { id: 'dated1', project: 'e', start: '2026-11-01T10:00:00.000Z', main: [resp(1000)] },
      ],
    });
    expect(ids(ok(ledger).rows)).toEqual(['dated1', 'empty1']);
    expect(ids(ok(ledger, { since: '2020-01-01' }).rows)).toEqual(['dated1']);
    expect(ids(ok(ledger, { until: '2030-01-01' }).rows)).toEqual(['dated1']);
  });

  it('warns when there are no sessions', async () => {
    const ledger = await load({ seed: 831, sessions: [] });
    const res = ok(ledger);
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
  });

  it('does not warn about missing data when a filter matches nothing', async () => {
    const res = ok(await load(branchesFixture), { project: 'nothing' });
    expect(res.rows).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('shows the coverage status per row', async () => {
    const res = ok(await load(coverageFixture));
    const status = Object.fromEntries(res.rows.map((r) => [r.session_id, r.coverage_status]));
    expect(status).toEqual({
      cov001: 'ok',
      cov002: 'ok',
      cov003: 'mismatch',
      cov004: 'partial',
      cov005: 'none',
    });
  });

  it('breaks ties by session id ascending in every sort', async () => {
    const same = (id: string): SessionSpec => ({
      id,
      project: 'tie',
      start: '2026-11-01T10:00:00.000Z',
      main: [resp(1000), { wait: 59000 }, resp(0, 50)],
    });
    const ledger = await load({ seed: 832, sessions: [same('tie-c'), same('tie-a'), same('tie-b')] });
    for (const sortBy of ['cost', 'start', 'duration'] as const) {
      expect(ids(ok(ledger, { sortBy }).rows)).toEqual(['tie-a', 'tie-b', 'tie-c']);
    }
  });

  it('sorts by duration descending with an unknown duration last', async () => {
    const ledger = await load({
      seed: 833,
      sessions: [
        { id: 'aa-nodur', project: 'dur', headRecords: false, main: [] },
        { id: 'bb-zero', project: 'dur', start: '2026-11-01T10:00:00.000Z', main: [resp(1000)] },
        {
          id: 'cc-long',
          project: 'dur',
          start: '2026-11-01T11:00:00.000Z',
          main: [resp(1000), { wait: 599000 }, resp(1000)],
        },
        {
          id: 'dd-mid',
          project: 'dur',
          start: '2026-11-01T12:00:00.000Z',
          main: [resp(1000), { wait: 119000 }, resp(1000)],
        },
      ],
    });
    const res = ok(ledger, { sortBy: 'duration' });
    expect(res.rows.map((r) => [r.session_id, r.wall_minutes])).toEqual([
      ['cc-long', 10],
      ['dd-mid', 2],
      ['bb-zero', 0],
      ['aa-nodur', null],
    ]);
  });

  it('reports subagents, loop findings and the subagent share', async () => {
    const reads: Step[] = [1, 2, 3].map(() => ({
      response: { model: 'claude-opus-5-5', usage: { input: 1000, output: 0 }, tools: [{ name: 'Read', input: 'same' }] },
    }));
    const ledger = await load({
      seed: 834,
      sessions: [
        {
          id: 'withsub',
          project: 'sub',
          main: reads,
          subagents: [
            {
              id: 'one',
              agentType: 'Explore',
              model: 'claude-opus-5-5',
              steps: [
                { response: { model: 'claude-opus-5-5', usage: { input: 3000, output: 0 }, tools: [{ name: 'Grep', input: 'g' }] } },
              ],
            },
          ],
        },
      ],
    });
    const res = ok(ledger);
    expect(res.rows[0]).toMatchObject({ subagents: 1, loop_findings: 1, cost_usd: 0.024, active_minutes: 0 });
    expect(res.totals.subagent_share).toBe(0.5);
  });

  it('describes the whole session in a branch-filtered row, and only the branch in branch_cost_usd and totals', async () => {
    const on = (branch: string, model: string, tool?: string): Step => ({
      response: { model, branch, usage: { input: 1000, output: 0 }, tools: tool === undefined ? [] : [{ name: tool, input: 'same' }] },
    });
    const ledger = await load({
      seed: 835,
      sessions: [
        {
          id: 'wholes',
          project: 'whole',
          main: [
            on('feat-x', 'claude-opus-5-5'),
            // On another branch: an unpriced model and a loop of three identical calls.
            on('main', 'claude-mystery-9'),
            on('main', 'claude-opus-5-5', 'Read'),
            on('main', 'claude-opus-5-5', 'Read'),
            on('main', 'claude-opus-5-5', 'Read'),
          ],
          costState: { totalCostUSD: 0.016 },
        },
      ],
    });
    // Opus input costs 4 USD per million in the eval table: 0.004 per priced response.
    const res = ok(ledger, { branch: 'feat-x' });
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      session_id: 'wholes',
      branch_count: 2,
      cost_usd: 0.016,
      branch_cost_usd: 0.004,
      cost_complete: false,
      coverage_status: 'ok',
      loop_findings: 1,
    });
    // The totals count the filtered branch only, where every response is priced.
    expect(res.totals).toMatchObject({ sessions: 1, cost_usd: 0.004, cost_complete: true, unpriced_models: [] });
  });

  it('counts loop findings of subagents in a row', async () => {
    const repeat: Step = { response: { model: 'claude-opus-5-5', usage: { input: 10, output: 0 }, tools: [{ name: 'Read', input: 'same' }] } };
    const ledger = await load({
      seed: 836,
      sessions: [{ id: 'subloop', project: 'p', main: [resp(10)], subagents: [{ id: 'l1', agentType: 'Explore', model: 'claude-opus-5-5', steps: [repeat, repeat, repeat] }] }],
    });
    expect(ok(ledger).rows[0]).toMatchObject({ subagents: 1, loop_findings: 1 });
  });

  it('sums the turn durations of the main transcript into active minutes', async () => {
    const ledger = await load({
      seed: 837,
      sessions: [{ id: 'active', project: 'p', main: [resp(10), { turnDuration: 90_000 }, resp(10), { turnDuration: 60_000 }] }],
    });
    expect(ok(ledger).rows[0]?.active_minutes).toBe(2.5);
  });

  it('outputs validate against the schema', async () => {
    const ledger = await load(branchesFixture);
    const base = ok(ledger, { branch: 'feat-x' });
    const parsed = ListSessionsSchema.parse({
      rows: base.rows,
      totals: base.totals,
      next_cursor: null,
      truncated_by_size: false,
      cost_basis: COST_BASIS,
      warnings: base.warnings,
    });
    expect(parsed.rows).toHaveLength(2);
    expect(() => ListSessionsSchema.parse({ ...parsed, extra: 1 })).toThrow();
  });
});
