import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { subagentsFixture } from '../eval/fixtures.js';
import { writeFixture, type FixtureSpec, type SessionSpec, type SubagentSpec } from '../eval/generator.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createMemoryStore, loadLedger, type Session } from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import { W, type ReportContext } from '../src/report/common.js';
import { buildSessionCost, sessionBranch, SessionCostSchema } from '../src/report/session-cost.js';
import type { LabelMode } from '../src/types.js';
import { loadTable } from './helpers.js';

const table = loadTable('eval/pricing.eval.json');
const fp = createFingerprinter(Buffer.alloc(32, 1));
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ctx = (labels: LabelMode = 'basic', overrideInvalid = false): ReportContext => ({
  pricing: table,
  labels,
  fp,
  overrideInvalid,
});

async function loadSession(spec: FixtureSpec): Promise<Session> {
  const root = mkdtempSync(join(tmpdir(), 'agent-ledger-session-cost-'));
  roots.push(root);
  const fixture = await writeFixture(root, spec);
  const ledger = await loadLedger({
    claudeDir: fixture.claudeDir,
    fp,
    adapter: claudeCodeAdapter,
    store: createMemoryStore(),
    logger: createMemoryLogger(),
  });
  const s = ledger.sessions[0];
  if (s === undefined) throw new Error('no session');
  return s;
}
const base = (): SessionSpec => {
  const s = subagentsFixture.sessions[0];
  if (s === undefined) throw new Error('no fixture session');
  return s;
};
const withSession = (over: Partial<SessionSpec>, seed = 820): FixtureSpec => ({
  seed,
  sessions: [{ ...base(), ...over }],
});
const NONE = { resolved: null, title: null };

describe('buildSessionCost', () => {
  it('splits cost by model, main and subagents', async () => {
    const res = buildSessionCost(await loadSession(subagentsFixture), { includeSubagents: true }, ctx(), NONE);
    expect(res).toMatchObject({
      session_id: 'subag1',
      cost_usd: 0.046,
      cost_complete: true,
      unpriced_models: [],
      tokens: { input: 4500, output: 800, cache_read: 10000, cache_write_5m: 4000, cache_write_1h: 1000 },
      models: [
        { model: 'claude-opus-5-5', responses: 3, cost_usd: 0.028 },
        { model: 'claude-sonnet-5-5', responses: 1, cost_usd: 0.018 },
      ],
      main: { responses: 2, cost_usd: 0.014, share: 0.3043 },
      subagents: [
        { agent_id: 'agent-explore01', agent_type: 'Explore', model: 'claude-sonnet-5-5', spawn_depth: 1, responses: 1, cost_usd: 0.018, share: 0.3913 },
        { agent_id: 'agent-gp02', agent_type: 'general-purpose', model: 'claude-opus-5-5', spawn_depth: 2, responses: 1, cost_usd: 0.014, share: 0.3043 },
      ],
      subagents_other: null,
      cache: { hit_rate: 0.5128, write_cost_usd: 0.018, write_cost_share: 0.3913, write_5m_tokens: 4000, write_1h_tokens: 1000 },
      top_tools: [
        { name: 'Read', calls: 2, errors: 1 },
        { name: 'Grep', calls: 1, errors: 0 },
        { name: 'Task', calls: 1, errors: 0 },
      ],
      compactions: 1,
      active_minutes: 1.5,
      human_turns: 1,
      shared_responses: 0,
      include_subagents: true,
      reconciliation: { computed_usd: 0.046, reported_usd: 0.047, coverage: 0.9787, status: 'ok' },
    });
    expect(res.warnings).toEqual([]);
  });

  it('include_subagents false keeps the full reconciliation', async () => {
    const res = buildSessionCost(await loadSession(subagentsFixture), { includeSubagents: false }, ctx(), NONE);
    expect(res).toMatchObject({
      cost_usd: 0.014,
      tokens: { input: 1500, output: 300, cache_read: 10000, cache_write_5m: 0, cache_write_1h: 0 },
      cache: { hit_rate: 0.8696 },
      subagents: [],
      subagents_other: null,
      include_subagents: false,
      top_tools: [
        { name: 'Read', calls: 1, errors: 0 },
        { name: 'Task', calls: 1, errors: 0 },
      ],
      reconciliation: { computed_usd: 0.046, coverage: 0.9787, status: 'ok' },
    });
  });

  it('lists 20 subagents and rolls up the rest', async () => {
    const subagents: SubagentSpec[] = Array.from({ length: 60 }, (_, i) => ({
      id: `sa${String(i).padStart(2, '0')}`,
      agentType: 'Explore',
      model: 'claude-sonnet-5-5',
      steps: [{ response: { model: 'claude-sonnet-5-5', usage: { input: 1000 + i, output: 10 } } }],
    }));
    const s = await loadSession(withSession({ subagents, costState: undefined }, 821));
    const res = buildSessionCost(s, { includeSubagents: true }, ctx(), NONE);
    expect(res.subagents).toHaveLength(20);
    expect(res.subagents_other).toMatchObject({ count: 40, responses: 40 });
    expect(res.subagents_other?.share).toBeGreaterThan(0);
    const costs = res.subagents.map((a) => a.cost_usd ?? 0);
    expect(costs).toEqual([...costs].sort((a, b) => b - a));
    expect(res.reconciliation).toBeNull();
  });

  it('labels by mode and adds the title only in full', async () => {
    const s = await loadSession(withSession({ title: 'a title' }, 822));
    const none = buildSessionCost(s, { includeSubagents: true }, ctx('none'), { resolved: null, title: 'a title' });
    expect(none.project).toMatch(/^p-[0-9a-f]{12}$/);
    expect(none.branch).toMatch(/^b-[0-9a-f]{12}$/);
    expect('title' in none).toBe(false);
    const basic = buildSessionCost(s, { includeSubagents: true }, ctx('basic'), { resolved: null, title: 'a title' });
    expect(basic.project).toBe('subag-proj');
    expect('title' in basic).toBe(false);
    const full = buildSessionCost(s, { includeSubagents: true }, ctx('full'), { resolved: null, title: 'a title' });
    expect(full.title).toBe('a title');
    const noTitle = buildSessionCost(s, { includeSubagents: true }, ctx('full'), NONE);
    expect(noTitle.title).toBeNull();
    for (const r of [none, basic, full]) expect(() => SessionCostSchema.parse(r)).not.toThrow();
  });

  it('explains partial and mismatched reconciliation in warnings', async () => {
    const partial = buildSessionCost(
      await loadSession(withSession({ costState: { totalCostUSD: 0.1 } }, 823)),
      { includeSubagents: true },
      ctx(),
      NONE,
    );
    expect(partial.reconciliation).toMatchObject({ coverage: 0.46, status: 'partial' });
    expect(partial.warnings).toEqual([W.partial(0.46)]);
    const mismatch = buildSessionCost(
      await loadSession(withSession({ costState: { totalCostUSD: 0.01 } }, 824)),
      { includeSubagents: true },
      ctx(),
      NONE,
    );
    expect(mismatch.reconciliation).toMatchObject({ coverage: 4.6, status: 'mismatch' });
    expect(mismatch.warnings).toEqual([W.mismatch(4.6)]);
  });

  it('warns about unverified prices and unpriced models', async () => {
    const extra = [
      { response: { model: 'claude-haiku-5-5', usage: { input: 100, output: 10 } } },
      { response: { model: 'claude-mystery-9', usage: { input: 100, output: 10 } } },
    ];
    const s = await loadSession(withSession({ main: [...base().main, ...extra] }, 825));
    const res = buildSessionCost(s, { includeSubagents: true }, ctx('basic', true), NONE);
    expect(res.warnings).toContain(W.unverified('claude-haiku-5-5'));
    expect(res.warnings).toContain(W.overrideInvalid);
    expect(res.unpriced_models).toEqual(['claude-mystery-9']);
    expect(res.cost_complete).toBe(false);
    const mystery = res.models.find((m) => m.model === 'claude-mystery-9');
    expect(mystery).toMatchObject({ responses: 1, unpriced_responses: 1, cost_usd: null });
    expect(res.models.at(-1)?.model).toBe('claude-mystery-9');
  });

  it('carries the resolved block and validates against the schema', async () => {
    const resolved = { input: 'current' as const, session_id: 'subag1', method: 'env' as const };
    const res = buildSessionCost(await loadSession(subagentsFixture), { includeSubagents: true }, ctx(), { resolved, title: null });
    expect(res.resolved).toEqual(resolved);
    expect(res.cost_basis).toMatch(/API-equivalent/);
    expect(res.start).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(() => SessionCostSchema.parse(res)).not.toThrow();
    expect(() => SessionCostSchema.parse({ ...res, extra: 1 })).toThrow();
  });
});

const resp = (model: string, branch?: string): { response: { model: string; usage: { input: number; output: number }; branch?: string } } => ({
  response: { model, usage: { input: 100, output: 10 }, ...(branch === undefined ? {} : { branch }) },
});
const sub = (id: string, steps: SubagentSpec['steps']): SubagentSpec => ({ id, agentType: 'Explore', model: 'claude-sonnet-5-5', steps });

describe('sessionBranch', () => {
  it('counts the distinct branches of main and subagent responses', async () => {
    const spec: FixtureSpec = {
      seed: 830,
      sessions: [
        {
          id: 'branch1',
          main: [resp('claude-opus-5-5', 'feat-a'), resp('claude-opus-5-5', 'feat-a')],
          subagents: [sub('b01', [resp('claude-sonnet-5-5', 'feat-b')]), sub('b02', [resp('claude-sonnet-5-5', 'feat-b')])],
        },
      ],
    };
    const s = await loadSession(spec);
    expect(sessionBranch(s)).toEqual({ branch: 'feat-a', branchCount: 2 });
    const res = buildSessionCost(s, { includeSubagents: false }, ctx(), NONE);
    expect(res).toMatchObject({ branch: 'feat-a', branch_count: 2 });
  });

  it('counts one branch for a single-branch session', async () => {
    const s = await loadSession({
      seed: 831,
      sessions: [{ id: 'branch2', main: [resp('claude-opus-5-5', 'only')], subagents: [sub('c01', [resp('claude-sonnet-5-5', 'only')])] }],
    });
    expect(sessionBranch(s)).toEqual({ branch: 'only', branchCount: 1 });
  });
});

describe('subagent model fallback', () => {
  const modelOf = async (models: string[]): Promise<string | null> => {
    const s = await loadSession({
      seed: 832,
      sessions: [{ id: 'fallbk1', main: [resp('claude-opus-5-5')], subagents: [sub('d01', models.map((m) => resp(m)))] }],
    });
    const t = s.subagents[0];
    if (t === undefined) throw new Error('no subagent');
    t.metaModel = null;
    return buildSessionCost(s, { includeSubagents: true }, ctx(), NONE).subagents[0]?.model ?? null;
  };

  it('uses the most frequent response model without a meta model', async () => {
    expect(await modelOf(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5'])).toBe('claude-sonnet-5-5');
  });

  it('breaks a tie by model name', async () => {
    expect(await modelOf(['claude-sonnet-5-5', 'claude-opus-5-5'])).toBe('claude-opus-5-5');
    expect(await modelOf(['claude-opus-5-5', 'claude-sonnet-5-5'])).toBe('claude-opus-5-5');
  });

  it('is null for a subagent without responses and without a meta model', async () => {
    expect(await modelOf([])).toBeNull();
  });
});
