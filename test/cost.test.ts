import { describe, expect, it } from 'vitest';
import {
  emptyTokens,
  hitRate,
  isComplete,
  minutes,
  ratio,
  reconcile,
  sumResponses,
  unverifiedModels,
  usd,
} from '../src/cost.js';
import type { CostStateEvent } from '../src/types.js';
import { mergePricing } from '../src/pricing.js';
import { loadTable, response as r } from './helpers.js';

const seed = loadTable('pricing.json');

function cs(totalCostUSD: number): CostStateEvent {
  return { totalCostUSD, modelUsage: {} };
}

describe('cost helpers', () => {
  it('rounds usd, ratio and minutes', () => {
    expect(usd(38_800_000)).toBe(0.0388);
    expect(ratio(20000 / 24200)).toBe(0.8264);
    expect(minutes(90_000)).toBe(1.5);
  });

  it('sums a split-usage session without double counting', () => {
    const totals = sumResponses(
      [
        r('claude-opus-5-5', { input: 1000, output: 500, cache_read: 20000, cache_write_5m: 2000, cache_write_1h: 1000 }),
        r('claude-opus-5-5', { input: 200, output: 100 }),
      ],
      seed,
    );
    expect(totals.nano).toBe(38_800_000);
    expect(totals.tokens).toEqual({ input: 1200, output: 600, cache_read: 20000, cache_write_5m: 2000, cache_write_1h: 1000 });
    expect(ratio(hitRate(totals.tokens) ?? 0)).toBe(0.8264);
    expect(totals.writeNano).toBe(18_000_000);
    expect(ratio(totals.writeNano / totals.nano)).toBe(0.4639);
    expect(totals.responses).toBe(2);
    expect(totals.models['claude-opus-5-5']).toMatchObject({ responses: 2, unpricedResponses: 0, nano: 38_800_000 });
    expect(isComplete(totals)).toBe(true);
  });

  it('excludes unpriced cost but counts its tokens', () => {
    const totals = sumResponses(
      [r('claude-mystery-9', { input: 1000, output: 1000 }), r('claude-opus-5-5', { input: 1000, output: 100 })],
      seed,
    );
    expect(totals.nano).toBe(6_000_000);
    expect(totals.unpriced).toEqual(['claude-mystery-9']);
    expect(totals.tokens.input).toBe(2000);
    expect(totals.unpricedResponses).toBe(1);
    expect(totals.models['claude-mystery-9']).toMatchObject({ responses: 1, unpricedResponses: 1, nano: 0 });
    expect(isComplete(totals)).toBe(false);
  });

  it('counts missing usage and unpriced web search as incomplete', () => {
    const noUsage = sumResponses([r('claude-opus-5-5', null)], seed);
    expect(noUsage).toMatchObject({ missingUsage: 1, responses: 1, nano: 0 });
    expect(isComplete(noUsage)).toBe(false);
    const web = sumResponses([r('claude-opus-5-5', { input: 10 }, { webSearchRequests: 2 })], { ...seed, web_search_per_1000: undefined });
    expect(web.unpricedWebSearch).toBe(2);
    expect(isComplete(web)).toBe(false);
    expect(isComplete(sumResponses([r('claude-opus-5-5', { input: 10 }, { webSearchRequests: 2 })], seed))).toBe(true);
  });

  it('prices a response with a usage gap from its usage, counts the gap and is incomplete', () => {
    const totals = sumResponses(
      [
        r('claude-opus-5-5', { input: 1000 }, { usageGaps: ['iterations_multi', 'geo_non_global'] }),
        r('claude-opus-5-5', { input: 1000 }, { usageGaps: ['geo_non_global'] }),
        r('claude-opus-5-5', { input: 1000 }),
      ],
      seed,
    );
    expect(totals.nano).toBe(12_000_000);
    expect(totals.usageGaps).toEqual({
      iterations_multi: 1, iterations_other_type: 0, iterations_mismatch: 0, geo_non_global: 2, cache_tier_unknown: 0,
      usage_count_invalid: 0,
    });
    expect(isComplete(totals)).toBe(false);
    // An unpriced response is already incomplete: its gaps are not counted again.
    const unpriced = sumResponses([r('claude-mystery-9', { input: 10 }, { usageGaps: ['iterations_multi'] })], seed);
    expect(unpriced.usageGaps.iterations_multi).toBe(0);
  });

  it('hitRate is null with no tokens and empty totals are complete', () => {
    expect(hitRate(emptyTokens())).toBeNull();
    expect(isComplete(sumResponses([], seed))).toBe(true);
  });

  it('classifies reconciliation on the rounded coverage', () => {
    expect(reconcile(9_000_000, cs(0.01))).toEqual({ computed_usd: 0.009, reported_usd: 0.01, coverage: 0.9, status: 'ok' });
    expect(reconcile(10_100_000, cs(0.01))?.status).toBe('ok');
    expect(reconcile(10_200_000, cs(0.01))?.status).toBe('mismatch');
    expect(reconcile(8_000_000, cs(0.01))?.status).toBe('partial');
    expect(reconcile(1, null)).toBeNull();
    expect(reconcile(1, cs(0))).toBeNull();
  });

  it('lists unverified models present in the totals', () => {
    // Every seed model is verified: mark one unverified through an override.
    const table = mergePricing(seed, { models: { 'claude-haiku-5-5': { verified: false } } });
    const responses = [r('claude-haiku-5-5', { input: 10 }), r('claude-opus-5-5', { input: 10 }), r('claude-mystery-9', { input: 10 })];
    expect(unverifiedModels(sumResponses(responses, table), table)).toEqual(['claude-haiku-5-5']);
    expect(unverifiedModels(sumResponses(responses, seed), seed)).toEqual([]);
  });
});
