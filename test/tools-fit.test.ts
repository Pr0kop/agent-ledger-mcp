import { describe, expect, it } from 'vitest';
import { createFingerprinter } from '../src/fingerprint.js';
import type { Session } from '../src/ledger.js';
import { W, type ReportContext } from '../src/report/common.js';
import { buildCompare, CompareSchema } from '../src/report/compare.js';
import {
  buildSessionCost,
  SessionCostSchema,
  type SessionCostLimits,
  type SessionCostResult,
} from '../src/report/session-cost.js';
import { STALE_ENV_WARNING } from '../src/resolve.js';
import { fitCompare, fitSessionCost } from '../src/tools/register.js';
import { MAX_RESULT_BYTES } from '../src/tools/result.js';
import { USAGE_GAPS } from '../src/types.js';
import { loadTable, response, transcript } from './helpers.js';

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
const ctx: ReportContext = {
  pricing: loadTable('eval/pricing.eval.json'),
  labels: 'basic',
  fp: createFingerprinter(Buffer.alloc(32, 1)),
  overrideInvalid: true,
};

/**
 * The contrived worst case: 12 models, 25 subagents (20 listed plus the rollup), 10 tool names of
 * 70 characters, every usage gap, an unverified model, the invalid override, a partial
 * reconciliation with its unpriced clause and the stale "current" warning.
 */
function worstCase(): Session {
  const tools = Array.from({ length: 10 }, (_, i) => `mcp__contrived_server_${i}__${'t'.repeat(70)}`.slice(0, 70));
  const main = transcript(
    Array.from({ length: 12 }, (_, i) =>
      response(i === 0 ? 'claude-haiku-5-5' : `claude-contrived-model-${String(i).padStart(2, '0')}`, { input: 1000, output: 100 }, {
        usageGaps: i === 0 ? [...USAGE_GAPS] : [],
        toolCalls: tools.map((name, k) => ({ toolUseId: `toolu_${i}_${k}`, name, fingerprint: 'f' })),
      }),
    ),
  );
  main.summary.costState = { totalCostUSD: 1000, modelUsage: {} };
  const subagents = Array.from({ length: 25 }, (_, i) => {
    const t = transcript([response('claude-opus-4-8', { input: 100 + i, output: 10 })], {
      agentId: `agent-${String(i).padStart(2, '0')}${'a'.repeat(30)}`,
    });
    t.agentType = 'general-purpose-contrived-type';
    return t;
  });
  return { id: 'worst-case-session', projectDir: 'p', project: 'contrived-project', start: null, end: null, main, subagents };
}

function buildWorst(s: Session): (limits?: SessionCostLimits) => SessionCostResult {
  return (limits) => {
    const r = buildSessionCost(s, { includeSubagents: true }, ctx, { resolved: null, title: null }, limits);
    r.warnings.push(STALE_ENV_WARNING);
    return r;
  };
}

describe('session_cost size guard', () => {
  it('the contrived worst case is over the cap, and the guard lists fewer subagents until it fits', () => {
    const s = worstCase();
    const build = buildWorst(s);
    const whole = build();
    expect(bytes(whole)).toBeGreaterThan(MAX_RESULT_BYTES);
    expect(whole.subagents).toHaveLength(20);

    const fitted = fitSessionCost(build);
    expect(bytes(fitted)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(() => SessionCostSchema.parse(fitted)).not.toThrow();
    expect(fitted.warnings).toEqual([...whole.warnings, W.shortened.session_cost(true, false)]);
    // Subagents go first: the tool list is still whole.
    expect(fitted.top_tools).toEqual(whole.top_tools);
    expect(fitted.subagents.length).toBeLessThan(20);
    expect(fitted.subagents).toEqual(whole.subagents.slice(0, fitted.subagents.length));
    expect(fitted.subagents_other?.count).toBe(25 - fitted.subagents.length);
    expect(fitted.subagents_other?.responses).toBe(25 - fitted.subagents.length);
    // Every subagent is still counted once: listed plus rollup equals the whole subagent cost.
    const nano = (usdValue: number): number => Math.round(usdValue * 1e9);
    const listed = (r: SessionCostResult): number =>
      r.subagents.reduce((n, a) => n + nano(a.cost_usd), 0) + nano(r.subagents_other?.cost_usd ?? 0);
    expect(Math.abs(listed(fitted) - listed(whole))).toBeLessThanOrEqual(25 * 1000);
    expect(fitted.cost_usd).toBe(whole.cost_usd);
  });

  it('cuts subagents to none before it cuts tools, one at a time, and keeps the last try when nothing fits', () => {
    const seen: SessionCostLimits[] = [];
    // A stand-in result whose size grows with the listed subagents and tools.
    const stub = (base: number, perSubagent = 400, subagents = 20) => (limits: SessionCostLimits = { subagents: 20, tools: 10 }): SessionCostResult => {
      seen.push(limits);
      const n = Math.min(limits.subagents, subagents);
      const t = Math.min(limits.tools, 10);
      return {
        subagents: Array.from({ length: n }, () => ({ pad: 'x'.repeat(perSubagent) })),
        top_tools: Array.from({ length: t }, () => ({ pad: 'y'.repeat(300) })),
        base: 'z'.repeat(base),
        warnings: [],
      } as unknown as SessionCostResult;
    };

    const fitted = fitSessionCost(stub(6000));
    expect(bytes(fitted)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(fitted.subagents).toHaveLength(0);
    expect(fitted.top_tools.length).toBeGreaterThan(0);
    expect(fitted.top_tools.length).toBeLessThan(10);
    expect(fitted.warnings).toEqual([W.shortened.session_cost(true, true)]);
    const firstToolCut = seen.findIndex((l) => l.tools < 10);
    expect(seen[firstToolCut - 1]).toEqual({ subagents: 0, tools: 10 });
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i - 1]!.subagents - seen[i]!.subagents + seen[i - 1]!.tools - seen[i]!.tools).toBe(1);
    }

    seen.length = 0;
    const hopeless = fitSessionCost(stub(20000));
    expect(hopeless.subagents).toHaveLength(0);
    expect(hopeless.top_tools).toHaveLength(0);
    expect(hopeless.warnings).toEqual([W.shortened.session_cost(true, true)]);
    expect(seen).toHaveLength(31);

    // No subagents listed (include_subagents false): only tools are cut, and the warning says so.
    seen.length = 0;
    const toolsOnly = fitSessionCost(stub(6000, 400, 0));
    expect(toolsOnly.top_tools.length).toBeLessThan(10);
    expect(toolsOnly.warnings).toEqual([W.shortened.session_cost(false, true)]);
    expect(seen[1]).toEqual({ subagents: 0, tools: 9 });

    seen.length = 0;
    const small = fitSessionCost(stub(100, 10));
    expect(small.warnings).toEqual([]);
    expect(seen).toHaveLength(1);
  });
});

describe('compare_sessions size guard', () => {
  // Long ids, and each session with its own unknown model, so unpriced_models grows too.
  function session(i: number): Session {
    const id = `${String(i).padStart(3, '0')}${'s'.repeat(125)}`;
    return {
      id,
      projectDir: 'p',
      project: null,
      start: null,
      end: null,
      main: transcript([response(`claude-unknown-model-${String(i).padStart(3, '0')}-${'m'.repeat(20)}`, { input: 100, output: 10 })]),
      subagents: [],
    };
  }

  it('lists fewer session ids, alternating from the longer side, until the result fits', () => {
    const a = Array.from({ length: 20 }, (_, i) => session(i));
    const b = Array.from({ length: 20 }, (_, i) => session(100 + i));
    const whole = buildCompare(a, b, ctx, []);
    whole.warnings.push(STALE_ENV_WARNING);
    expect(bytes(whole)).toBeGreaterThan(MAX_RESULT_BYTES);
    const before = structuredClone(whole);

    const fitted = fitCompare(whole);
    expect(bytes(fitted)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(() => CompareSchema.parse(fitted)).not.toThrow();
    expect(fitted.warnings).toEqual([...before.warnings, W.shortened.compare_sessions(true, true)]);
    expect(fitted.a.sessions).toBe(20);
    expect(fitted.b.sessions).toBe(20);
    expect(fitted.a.session_ids).toEqual(before.a.session_ids.slice(0, fitted.a.session_ids.length));
    expect(fitted.b.session_ids).toEqual(before.b.session_ids.slice(0, fitted.b.session_ids.length));
    expect(Math.abs(fitted.a.session_ids.length - fitted.b.session_ids.length)).toBeLessThanOrEqual(1);
    expect(fitted.a.session_ids.length).toBeLessThan(20);
    // Everything but the id lists and the warning is unchanged, and the input was not modified.
    expect({ ...fitted, a: { ...fitted.a, session_ids: [] }, b: { ...fitted.b, session_ids: [] }, warnings: [] }).toEqual({
      ...before,
      a: { ...before.a, session_ids: [] },
      b: { ...before.b, session_ids: [] },
      warnings: [],
    });
    expect(whole).toEqual(before);
  });

  it('names only the side it shortened', () => {
    const whole = buildCompare(
      Array.from({ length: 20 }, (_, i) => session(i)),
      [session(100)],
      ctx,
      [],
    );
    whole.warnings.push(STALE_ENV_WARNING);
    for (let i = 0; i < 40; i++) whole.warnings.push(`filler warning ${i} ${'w'.repeat(60)}`);
    expect(bytes(whole)).toBeGreaterThan(MAX_RESULT_BYTES);
    const fitted = fitCompare(whole);
    expect(bytes(fitted)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(fitted.b.session_ids).toHaveLength(1);
    expect(fitted.a.session_ids.length).toBeLessThan(20);
    expect(fitted.warnings[fitted.warnings.length - 1]).toBe(W.shortened.compare_sessions(true, false));
  });

  it('has one fixed sentence per shortened part, with no id or count', () => {
    const prefix = 'the result was shortened to fit the size limit: ';
    expect(W.shortened.compare_sessions(true, false)).toBe(
      `${prefix}a.session_ids lists only some of the sessions of side a (a.sessions gives the count)`,
    );
    expect(W.shortened.compare_sessions(false, true)).toBe(
      `${prefix}b.session_ids lists only some of the sessions of side b (b.sessions gives the count)`,
    );
    expect(W.shortened.compare_sessions(true, true)).toBe(
      `${prefix}a.session_ids and b.session_ids list only some of the sessions of their side (a.sessions and b.sessions give the counts)`,
    );
    expect(W.shortened.session_cost(true, false)).toBe(
      `${prefix}subagents lists fewer subagents (the rest are counted in subagents_other)`,
    );
    expect(W.shortened.session_cost(false, true)).toBe(`${prefix}top_tools lists fewer tools`);
    expect(W.shortened.session_cost(true, true)).toBe(
      `${prefix}subagents lists no subagents (all are counted in subagents_other) and top_tools lists fewer tools`,
    );
  });

  it('returns a result that fits as it is', () => {
    const whole = buildCompare([session(1)], [session(2)], ctx, []);
    expect(fitCompare(whole)).toEqual(whole);
  });
});
