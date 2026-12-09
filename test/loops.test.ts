import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFixture, type FixtureSpec, type ToolSpec } from '../eval/generator.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createMemoryStore, loadLedger, type Session } from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import { callSequence, detectLoops, sessionFindings, type CallRecord } from '../src/loops.js';
import { response as makeResponse, loadTable, transcript } from './helpers.js';

const table = loadTable('pricing.json');
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OPTS = { minRepeats: 3, window: 15 };
const SHARE = 1_400_000;

function call(pos: number, o: Partial<CallRecord> = {}): CallRecord {
  return { pos, name: 'Read', fp: 'fp-a', isError: false, errorFp: null, costShareNano: SHARE, costComplete: true, unpricedKey: null, ...o };
}
/** Fills positions 0..max with distinct filler calls, then overrides the given ones. */
function seq(max: number, at: Record<number, Partial<CallRecord>>): CallRecord[] {
  return Array.from({ length: max + 1 }, (_, pos) => call(pos, { fp: `filler-${pos}`, name: 'Other', ...at[pos] }));
}
function same(positions: number[], o: Partial<CallRecord> = {}): CallRecord[] {
  const at: Record<number, Partial<CallRecord>> = {};
  for (const p of positions) at[p] = { fp: 'fp-a', name: 'Read', ...o };
  return seq(Math.max(...positions), at);
}

describe('detectLoops', () => {
  it('R1 finds four identical calls', () => {
    const f = detectLoops(same([0, 1, 2, 3]), OPTS, 'main');
    expect(f).toMatchObject([{ rule: 'R1', tool: 'Read', fingerprint: 'fp-a', count: 4, first: 0, last: 3, wastedNano: 4_200_000, wastedComplete: true, transcript: 'main' }]);
  });

  it('R1 extends while gaps stay inside the window', () => {
    const f = detectLoops(same([0, 5, 10, 22, 30]), OPTS, 'main');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ count: 5, first: 0, last: 30 });
  });

  it('R1 ignores near misses', () => {
    expect(detectLoops(same([0, 20, 40]), OPTS, 'main')).toEqual([]);
    expect(detectLoops(same([0, 10, 20]), OPTS, 'main')).toEqual([]);
  });

  it('R1 honours min_repeats 2', () => {
    const f = detectLoops(same([0, 10]), { minRepeats: 2, window: 15 }, 'main');
    expect(f).toMatchObject([{ rule: 'R1', count: 2 }]);
  });

  it('R3 finds four consecutive failing calls of one tool', () => {
    const at: Record<number, Partial<CallRecord>> = {};
    for (const p of [0, 1, 2, 3]) at[p] = { name: 'Bash', isError: true, errorFp: `e-${p}` };
    const f = detectLoops(seq(3, at), OPTS, 'main');
    expect(f).toMatchObject([{ rule: 'R3', tool: 'Bash', fingerprint: null, count: 4, first: 0, last: 3 }]);
  });

  it('R3 ignores a run of three, a success inside the run and a tool switch', () => {
    const fail = (name: string, p: number): Partial<CallRecord> => ({ name, isError: true, errorFp: `e-${p}` });
    expect(detectLoops(seq(2, { 0: fail('Bash', 0), 1: fail('Bash', 1), 2: fail('Bash', 2) }), OPTS, 'main')).toEqual([]);
    expect(
      detectLoops(seq(4, { 0: fail('Bash', 0), 1: fail('Bash', 1), 3: fail('Bash', 3), 4: fail('Bash', 4) }), OPTS, 'main'),
    ).toEqual([]);
    expect(
      detectLoops(seq(3, { 0: fail('Bash', 0), 1: fail('Bash', 1), 2: fail('Edit', 2), 3: fail('Edit', 3) }), OPTS, 'main'),
    ).toEqual([]);
  });

  it('R2 finds a repeated error with other calls between', () => {
    const f = detectLoops(seq(12, { 8: { isError: true, errorFp: 'E' }, 10: { isError: true, errorFp: 'E' }, 12: { isError: true, errorFp: 'E' } }), OPTS, 'main');
    expect(f).toMatchObject([{ rule: 'R2', fingerprint: 'E', count: 3, first: 8, last: 12 }]);
  });

  it('R2 counts the window in calls, not errors', () => {
    const e = { isError: true, errorFp: 'E' };
    expect(detectLoops(seq(16, { 0: e, 8: e, 16: e }), OPTS, 'main')).toEqual([]);
  });

  it('R1 claims identical failing calls before R3 and R2', () => {
    const f = detectLoops(same([0, 1, 2, 3], { name: 'Bash', isError: true, errorFp: 'E' }), OPTS, 'main');
    expect(f).toHaveLength(1);
    expect(f[0]?.rule).toBe('R1');
  });

  it('R3 claims distinct failing calls with one error before R2', () => {
    const at: Record<number, Partial<CallRecord>> = {};
    for (const p of [0, 1, 2, 3]) at[p] = { name: 'Bash', isError: true, errorFp: 'E' };
    const f = detectLoops(seq(3, at), OPTS, 'main');
    expect(f).toHaveLength(1);
    expect(f[0]?.rule).toBe('R3');
  });

  it('R1 start window boundary', () => {
    expect(detectLoops(same([0, 7, 14]), OPTS, 'main')).toMatchObject([{ rule: 'R1', count: 3, last: 14 }]);
    expect(detectLoops(same([0, 7, 15]), OPTS, 'main')).toEqual([]);
  });

  it('R1 extension boundary', () => {
    expect(detectLoops(same([0, 1, 2, 16]), OPTS, 'main')).toMatchObject([{ count: 4, last: 16 }]);
    const f = detectLoops(same([0, 1, 2, 17]), OPTS, 'main');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ count: 3, last: 2 });
  });

  it('sorts findings by first position', () => {
    const at: Record<number, Partial<CallRecord>> = {};
    for (const p of [0, 1, 2, 3]) at[p] = { name: 'Bash', isError: true, errorFp: `e-${p}`, fp: `b-${p}` };
    for (const p of [4, 5, 6]) at[p] = { name: 'Read', fp: 'fp-a' };
    expect(detectLoops(seq(6, at), OPTS, 'main').map((f) => f.rule)).toEqual(['R3', 'R1']);
  });

  it('R2 needs isError', () => {
    const e = { isError: false, errorFp: 'E' };
    expect(detectLoops(seq(2, { 0: e, 1: e, 2: e }), OPTS, 'main')).toEqual([]);
  });

  it('marks wasted cost incomplete for unpriced calls', () => {
    const f = detectLoops(
      same([0, 1, 2], { costShareNano: SHARE }).map((c) => (c.pos === 2 ? { ...c, costShareNano: null, costComplete: false } : c)),
      OPTS,
      'main',
    );
    expect(f[0]).toMatchObject({ wastedNano: SHARE, wastedComplete: false });
  });

  it('adds a lower-bound share to the wasted cost and marks it incomplete', () => {
    const f = detectLoops(same([0, 1, 2]).map((c) => (c.pos === 2 ? { ...c, costComplete: false } : c)), OPTS, 'main');
    expect(f[0]).toMatchObject({ wastedNano: 2 * SHARE, wastedComplete: false });
  });

  it('collects the unpriced keys of the calls after the first', () => {
    const unpriced = { costShareNano: null, costComplete: false, unpricedKey: 'claude-mystery-9' };
    const later = same([0, 1, 2]).map((c) => (c.pos > 0 ? { ...c, ...unpriced } : c));
    expect(detectLoops(later, OPTS, 'main')[0]).toMatchObject({ unpriced: ['claude-mystery-9'], wastedComplete: false });
    const first = same([0, 1, 2]).map((c) => (c.pos === 0 ? { ...c, ...unpriced } : c));
    expect(detectLoops(first, OPTS, 'main')[0]).toMatchObject({ unpriced: [], wastedComplete: true });
  });
});

async function loadSession(spec: FixtureSpec): Promise<Session> {
  const root = mkdtempSync(join(tmpdir(), 'agent-ledger-loops-'));
  roots.push(root);
  const fixture = await writeFixture(root, spec);
  const ledger = await loadLedger({
    claudeDir: fixture.claudeDir,
    fp: createFingerprinter(Buffer.alloc(32, 1)),
    adapter: claudeCodeAdapter,
    store: createMemoryStore(),
    logger: createMemoryLogger(),
  });
  const s = ledger.sessions[0];
  if (s === undefined) throw new Error('no session');
  return s;
}
const read = (): { response: { model: string; tools: ToolSpec[] } } => ({
  response: { model: 'claude-opus-5-5', tools: [{ name: 'Read', input: 'a' }] },
});

describe('callSequence and sessionFindings', () => {
  it('callSequence splits a response cost across its parallel calls', async () => {
    const s = await loadSession({
      seed: 802,
      sessions: [
        {
          id: 'split1',
          main: [{ response: { model: 'claude-opus-5-5', usage: { input: 100, output: 50 }, tools: [{ name: 'Read', input: 'a' }, { name: 'Grep', input: 'b' }] } }],
        },
      ],
    });
    const calls = callSequence(s.main, table);
    expect(calls.map((c) => [c.pos, c.name, c.costShareNano])).toEqual([[0, 'Read', 700_000], [1, 'Grep', 700_000]]);
  });

  it('callSequence leaves out a share with unpriced web search and flags a usage gap', () => {
    const call = { toolUseId: 't1', name: 'Read', fingerprint: 'f' };
    const noWebPrice = { ...table, web_search_per_1000: undefined };
    const t = transcript([
      makeResponse('claude-opus-5-5', { input: 100, output: 50 }, { toolCalls: [call] }),
      makeResponse('claude-opus-5-5', { input: 100, output: 50 }, { toolCalls: [call], webSearchRequests: 2 }),
      makeResponse('claude-opus-5-5', { input: 100, output: 50 }, { toolCalls: [call], usageGaps: ['geo_non_global'] }),
    ]);
    expect(callSequence(t, noWebPrice).map((c) => [c.costShareNano, c.costComplete, c.unpricedKey])).toEqual([
      [1_400_000, true, null],
      [null, false, null],
      [1_400_000, false, null],
    ]);
  });

  it('callSequence joins a result only within its own transcript', () => {
    const call = { toolUseId: 'toolu_same_id', name: 'Bash', fingerprint: 'f' };
    const failed = [{ toolUseId: 'toolu_same_id', isError: true, errorFingerprint: 'e' }];
    const withResult = transcript([makeResponse('claude-opus-5-5', { input: 100, output: 50 }, { toolCalls: [call] })], { toolResults: failed });
    const without = transcript([makeResponse('claude-opus-5-5', { input: 100, output: 50 }, { toolCalls: [call] })], { agentId: 'agent-x1' });
    expect(callSequence(withResult, table)).toMatchObject([{ isError: true, errorFp: 'e' }]);
    expect(callSequence(without, table)).toMatchObject([{ isError: false, errorFp: null }]);
  });

  it('a call with an empty tool_use id never matches a result', () => {
    const r = makeResponse('claude-opus-5-5', { input: 100, output: 50 }, { toolCalls: [{ toolUseId: '', name: 'Bash', fingerprint: 'f' }] });
    const t = transcript([r], { toolResults: [{ toolUseId: '', isError: true, errorFingerprint: 'x' }] });
    expect(callSequence(t, table)).toMatchObject([{ isError: false, errorFp: null }]);
  });

  it('sessionFindings analyses each transcript separately', async () => {
    const s = await loadSession({
      seed: 803,
      sessions: [
        {
          id: 'sepr01',
          main: [read(), read()],
          subagents: [{ id: 'sep01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [read(), read()] }],
        },
      ],
    });
    expect(sessionFindings(s, { ...OPTS, includeSubagents: true }, table)).toEqual([]);
  });

  it('sessionFindings honours includeSubagents', async () => {
    const s = await loadSession({
      seed: 804,
      sessions: [
        {
          id: 'incl01',
          main: [read()],
          subagents: [{ id: 'inc01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [read(), read(), read()] }],
        },
      ],
    });
    const on = sessionFindings(s, { ...OPTS, includeSubagents: true }, table);
    expect(on).toMatchObject([{ rule: 'R1', transcript: 'agent-inc01', count: 3 }]);
    expect(sessionFindings(s, { ...OPTS, includeSubagents: false }, table)).toEqual([]);
  });
});
