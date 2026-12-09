import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareFixture, loopsFixture, subagentsFixture } from '../eval/fixtures.js';
import { writeFixture, type FixtureSpec, type SessionSpec, type Step } from '../eval/generator.js';
import { COST_BASIS } from '../src/cost.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createMemoryStore, loadLedger, type Session } from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import { W, type ReportContext } from '../src/report/common.js';
import { buildCompare, CAVEAT, CompareSchema, stat } from '../src/report/compare.js';
import { loadTable } from './helpers.js';

const table = loadTable('eval/pricing.eval.json');
const fp = createFingerprinter(Buffer.alloc(32, 1));
const ctx: ReportContext = { pricing: table, labels: 'basic', fp, overrideInvalid: false };
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function load(spec: FixtureSpec): Promise<Map<string, Session>> {
  const root = mkdtempSync(join(tmpdir(), 'agent-ledger-compare-'));
  roots.push(root);
  const fixture = await writeFixture(root, spec);
  const ledger = await loadLedger({
    claudeDir: fixture.claudeDir,
    fp,
    adapter: claudeCodeAdapter,
    store: createMemoryStore(),
    logger: createMemoryLogger(),
  });
  return ledger.byId;
}
function pick(map: Map<string, Session>, names: string[]): Session[] {
  return names.map((n) => {
    const s = map.get(n);
    if (s === undefined) throw new Error(`no session ${n}`);
    return s;
  });
}
const resp = (input: number, output = 0, model = 'claude-opus-5-5'): Step => ({
  response: { model, usage: { input, output }, tools: [] },
});
const one = (id: string, steps: Step[], start = '2026-11-01T10:00:00.000Z'): SessionSpec => ({
  id,
  project: 'cmp',
  start,
  main: steps,
});
const nullStat = { mean: null, median: null, min: null, max: null };
const nullDelta = { mean_abs: null, median_abs: null, mean_pct: null };

describe('stat', () => {
  it('handles empty and even-length input', () => {
    expect(stat([])).toEqual(nullStat);
    expect(stat([1, 2, 3, 4])).toEqual({ mean: 2.5, median: 2.5, min: 1, max: 4 });
    expect(stat([4, 1, 3, 2]).median).toBe(2.5);
    expect(stat([7])).toEqual({ mean: 7, median: 7, min: 7, max: 7 });
  });
  it('keeps the median apart from the mean and does not reorder its input', () => {
    const values = [9, 1, 2];
    expect(stat(values)).toEqual({ mean: 4, median: 2, min: 1, max: 9 });
    expect(values).toEqual([9, 1, 2]);
  });
  it('does not round', () => {
    expect(stat([0.1, 0.2, 0.2]).mean).toBeCloseTo(0.5 / 3, 12);
    expect(stat([0.1, 0.2, 0.2]).mean).not.toBe(0.1667);
  });
});

describe('buildCompare', () => {
  it('reports per side stats, deltas and the caveat', async () => {
    const s = await load(compareFixture);
    const res = buildCompare(pick(s, ['sess01', 'sess02']), pick(s, ['sess03', 'sess04']), ctx, []);
    expect(res.a.cost_usd).toEqual({ mean: 0.02, median: 0.02, min: 0.01, max: 0.03 });
    expect(res.b.cost_usd).toEqual({ mean: 0.006, median: 0.006, min: 0.005, max: 0.007 });
    expect(res.delta.cost_usd).toEqual({ mean_abs: -0.014, median_abs: -0.014, mean_pct: -0.7 });
    expect(res.a).toMatchObject({ sessions: 2, session_ids: ['sess01', 'sess02'] });
    expect(res.b).toMatchObject({ sessions: 2, session_ids: ['sess03', 'sess04'] });
    expect(res.a.responses).toEqual({ mean: 1, median: 1, min: 1, max: 1 });
    expect(res.a.tool_calls).toEqual({ mean: 0, median: 0, min: 0, max: 0 });
    expect(res.a.cache_hit_rate).toEqual({ mean: 0, median: 0, min: 0, max: 0 });
    expect(res.a.subagent_share).toEqual({ mean: 0, median: 0, min: 0, max: 0 });
    expect(res.a.loop_findings).toEqual({ mean: 0, median: 0, min: 0, max: 0 });
    expect(res.delta.responses).toEqual({ mean_abs: 0, median_abs: 0, mean_pct: 0 });
    expect(Object.keys(res.delta).sort()).toEqual(
      ['cache_hit_rate', 'cost_usd', 'loop_findings', 'responses', 'subagent_share', 'tool_calls'],
    );
    expect(res.caveat).toBe(CAVEAT);
    expect(res.cost_complete).toBe(true);
    expect(res.unpriced_models).toEqual([]);
    expect(res.resolved).toEqual([]);
    expect(res.cost_basis).toBe(COST_BASIS);
    expect(res.warnings).toEqual([]);
  });

  it('drops the caveat only when both sides have three sessions', async () => {
    const mk = (n: string, input: number): SessionSpec => one(n, [resp(input)]);
    const s = await load({
      seed: 840,
      sessions: [mk('a1', 1000), mk('a2', 2000), mk('a3', 3000), mk('b1', 1000), mk('b2', 1000), mk('b3', 1000)],
    });
    const a = pick(s, ['a1', 'a2', 'a3']);
    const b = pick(s, ['b1', 'b2', 'b3']);
    expect(buildCompare(a, b, ctx, []).caveat).toBeNull();
    expect(buildCompare(a, b.slice(0, 2), ctx, []).caveat).toBe(CAVEAT);
    expect(buildCompare(a.slice(0, 2), b, ctx, []).caveat).toBe(CAVEAT);
  });

  it('reports a median that differs from the mean', async () => {
    const mk = (n: string, input: number): SessionSpec => one(n, [resp(input)]);
    const s = await load({
      seed: 841,
      sessions: [mk('a1', 2500), mk('a2', 2500), mk('a3', 20000), mk('b1', 2500), mk('b2', 2500), mk('b3', 5000)],
    });
    const res = buildCompare(pick(s, ['a1', 'a2', 'a3']), pick(s, ['b1', 'b2', 'b3']), ctx, []);
    // A costs 0.01, 0.01, 0.08; B costs 0.01, 0.01, 0.02.
    expect(res.a.cost_usd).toEqual({ mean: 0.033333, median: 0.01, min: 0.01, max: 0.08 });
    expect(res.b.cost_usd).toEqual({ mean: 0.013333, median: 0.01, min: 0.01, max: 0.02 });
    expect(res.delta.cost_usd).toEqual({ mean_abs: -0.02, median_abs: 0, mean_pct: -0.6 });
  });

  it('gives a null mean_pct when the A mean is zero, and nulls for an empty side', async () => {
    const s = await load({
      seed: 842,
      sessions: [one('z1', [resp(0)]), one('z2', [resp(0)]), one('p1', [resp(2500)]), one('p2', [resp(7500)])],
    });
    const zero = pick(s, ['z1', 'z2']);
    const pos = pick(s, ['p1', 'p2']);
    const res = buildCompare(zero, pos, ctx, []);
    expect(res.a.cost_usd.mean).toBe(0);
    expect(res.delta.cost_usd).toEqual({ mean_abs: 0.02, median_abs: 0.02, mean_pct: null });
    const back = buildCompare(pos, zero, ctx, []);
    expect(back.delta.cost_usd).toEqual({ mean_abs: -0.02, median_abs: -0.02, mean_pct: -1 });
    const empty = buildCompare([], pos, ctx, []);
    expect(empty.a).toMatchObject({ sessions: 0, session_ids: [], cost_usd: nullStat, loop_findings: nullStat });
    expect(empty.delta.cost_usd).toEqual(nullDelta);
    expect(empty.delta.cache_hit_rate).toEqual(nullDelta);
    expect(empty.caveat).toBe(CAVEAT);
  });

  it('measures responses, tool calls, cache hit rate, subagent share and loop findings', async () => {
    const s = await load({ seed: 843, sessions: [...subagentsFixture.sessions, ...loopsFixture.sessions] });
    const sub = pick(s, ['subag1']);
    const loops = pick(s, ['loops1']);
    const res = buildCompare(sub, loops, ctx, []);
    expect(res.a.responses).toEqual({ mean: 4, median: 4, min: 4, max: 4 });
    expect(res.a.tool_calls).toEqual({ mean: 4, median: 4, min: 4, max: 4 });
    expect(res.a.cache_hit_rate.mean).toBe(0.5128);
    expect(res.a.subagent_share.mean).toBe(0.6957);
    expect(res.a.loop_findings.mean).toBe(0);
    expect(res.b.responses.mean).toBe(12);
    expect(res.b.tool_calls.mean).toBe(13);
    expect(res.b.loop_findings.mean).toBe(3);
    expect(res.b.cache_hit_rate.mean).toBe(0);
    expect(res.delta.loop_findings).toEqual({ mean_abs: 3, median_abs: 3, mean_pct: null });
    expect(res.delta.responses).toEqual({ mean_abs: 8, median_abs: 8, mean_pct: 2 });
  });

  it('rounds the delta from the unrounded means, not from the rounded side values', async () => {
    // Haiku input costs 0.1 USD per million tokens: 4 tokens = 0.0000004, 16 tokens = 0.0000016.
    const s = await load({
      seed: 846,
      sessions: [one('tiny1', [resp(4, 0, 'claude-haiku-5-5')]), one('tiny2', [resp(16, 0, 'claude-haiku-5-5')], '2026-11-01T11:00:00.000Z')],
    });
    const res = buildCompare(pick(s, ['tiny1']), pick(s, ['tiny2']), ctx, []);
    expect(res.a.cost_usd.mean).toBe(0);
    expect(res.b.cost_usd.mean).toBe(0.000002);
    // From the rounded sides this would be 0.000002 and a null percentage (a mean of 0).
    expect(res.delta.cost_usd).toEqual({ mean_abs: 0.000001, median_abs: 0.000001, mean_pct: 3 });
  });

  it('counts loop findings of subagents too', async () => {
    const repeat: Step = { response: { model: 'claude-opus-5-5', usage: { input: 10, output: 10 }, tools: [{ name: 'Read', input: 'same' }] } };
    const s = await load({
      seed: 847,
      sessions: [
        {
          ...one('subloop', [resp(10)]),
          subagents: [{ id: 'l01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [repeat, repeat, repeat] }],
        },
        one('noloop', [resp(10)], '2026-11-01T11:00:00.000Z'),
      ],
    });
    const res = buildCompare(pick(s, ['subloop']), pick(s, ['noloop']), ctx, []);
    expect(res.a.loop_findings.mean).toBe(1);
    expect(res.b.loop_findings.mean).toBe(0);
  });

  it('leaves sessions without a hit rate or without cost out of those stats', async () => {
    const s = await load({
      seed: 844,
      sessions: [
        one('h1', [{ response: { model: 'claude-opus-5-5', usage: { input: 1000, output: 0, cache_read: 3000 }, tools: [] } }]),
        one('h2', [resp(0)]),
        one('h3', [resp(2500)]),
      ],
    });
    const res = buildCompare(pick(s, ['h1', 'h2']), pick(s, ['h3']), ctx, []);
    // h2 has no input tokens at all: no hit rate and zero cost, so no share either.
    expect(res.a.cache_hit_rate).toEqual({ mean: 0.75, median: 0.75, min: 0.75, max: 0.75 });
    expect(res.a.subagent_share).toEqual({ mean: 0, median: 0, min: 0, max: 0 });
    expect(res.a.responses.mean).toBe(1);
    expect(res.a.cost_usd.mean).toBe(0.0023);
    const none = buildCompare(pick(s, ['h2']), pick(s, ['h3']), ctx, []);
    expect(none.a.cache_hit_rate).toEqual(nullStat);
    expect(none.a.subagent_share).toEqual(nullStat);
    expect(none.delta.subagent_share).toEqual(nullDelta);
  });

  it('flags incomplete cost when a side has an unpriced session', async () => {
    const s = await load({
      seed: 845,
      sessions: [
        one('u1', [resp(2500), resp(1000, 0, 'claude-mystery-9')]),
        one('u2', [resp(2500)]),
        one('u3', [resp(1000, 0, 'claude-zeta-1')]),
      ],
    });
    const ok = buildCompare(pick(s, ['u2']), pick(s, ['u2']), ctx, []);
    expect(ok.cost_complete).toBe(true);
    const res = buildCompare(pick(s, ['u2']), pick(s, ['u1', 'u3']), ctx, []);
    expect(res.cost_complete).toBe(false);
    expect(res.unpriced_models).toEqual(['claude-mystery-9', 'claude-zeta-1']);
    expect(res.b.cost_usd.mean).toBe(0.005);
    const flipped = buildCompare(pick(s, ['u1']), pick(s, ['u2']), ctx, []);
    expect(flipped.cost_complete).toBe(false);
    expect(flipped.unpriced_models).toEqual(['claude-mystery-9']);
  });

  it('warns about unverified prices and passes resolved through', async () => {
    const s = await load({ seed: 846, sessions: [one('v1', [resp(1000, 0, 'claude-fable-5-2')]), one('v2', [resp(1000)])] });
    const resolved = [{ input: 'current' as const, session_id: 'v1', method: 'env' as const }];
    const res = buildCompare(pick(s, ['v1']), pick(s, ['v2']), ctx, resolved);
    expect(res.warnings).toEqual([W.unverified('claude-fable-5-2')]);
    expect(res.resolved).toEqual(resolved);
  });

  it('outputs validate against their schemas', async () => {
    const s = await load(compareFixture);
    const res = buildCompare(pick(s, ['sess01', 'sess02']), pick(s, ['sess03', 'sess04']), ctx, [
      { input: 'current', session_id: 'sess01', method: 'latest_in_project' },
    ]);
    expect(CompareSchema.parse(res)).toEqual(res);
    expect(() => CompareSchema.parse({ ...res, extra: 1 })).toThrow();
    const empty = buildCompare([], [], ctx, []);
    expect(CompareSchema.parse(empty)).toEqual(empty);
  });
});
