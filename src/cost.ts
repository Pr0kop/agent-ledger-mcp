import { lookupModel, priceResponse, type PricingTable } from './pricing.js';
import { USAGE_GAPS, type CostStateEvent, type ResponseEvent, type TokenCounts, type UsageGap } from './types.js';

export const COST_BASIS = 'API-equivalent cost at list prices (USD); subscription plans are billed differently';

export function usd(nano: number): number {
  return Math.round(nano / 1000) / 1e6;
}
export function ratio(x: number): number {
  return Math.round(x * 1e4) / 1e4;
}
export function minutes(ms: number): number {
  return Math.round(ms / 6000) / 10;
}

export interface ModelTotals {
  responses: number;
  unpricedResponses: number;
  tokens: TokenCounts;
  nano: number;
}
export interface CostTotals {
  nano: number;
  writeNano: number;
  tokens: TokenCounts;
  responses: number;
  unpricedResponses: number;
  unpriced: string[];
  missingUsage: number;
  unpricedWebSearch: number;
  /** Priced responses per usage gap: each makes the cost a lower bound. */
  usageGaps: Record<UsageGap, number>;
  models: Record<string, ModelTotals>;
}

export function emptyTokens(): TokenCounts {
  return { input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 };
}

function addTokens(into: TokenCounts, from: TokenCounts): void {
  into.input += from.input;
  into.output += from.output;
  into.cache_read += from.cache_read;
  into.cache_write_5m += from.cache_write_5m;
  into.cache_write_1h += from.cache_write_1h;
}

export function sumResponses(rs: Iterable<ResponseEvent>, table: PricingTable): CostTotals {
  const totals: CostTotals = {
    nano: 0, writeNano: 0, tokens: emptyTokens(), responses: 0, unpricedResponses: 0,
    unpriced: [], missingUsage: 0, unpricedWebSearch: 0,
    usageGaps: Object.fromEntries(USAGE_GAPS.map((g) => [g, 0])) as Record<UsageGap, number>,
    // A null prototype keeps a model id such as `__proto__` an ordinary key; it is copied to a
    // plain object before it is returned.
    models: Object.create(null) as Record<string, ModelTotals>,
  };
  const unpriced = new Set<string>();
  for (const r of rs) {
    const cost = priceResponse(r, table);
    totals.responses += 1;
    const entry = (totals.models[r.model] ??= {
      responses: 0, unpricedResponses: 0, tokens: emptyTokens(), nano: 0,
    });
    entry.responses += 1;
    if (r.usage !== null) {
      addTokens(totals.tokens, r.usage);
      addTokens(entry.tokens, r.usage);
    }
    if (cost.missingUsage) {
      totals.missingUsage += 1;
    } else if (cost.nano === null) {
      totals.unpricedResponses += 1;
      entry.unpricedResponses += 1;
      if (cost.unpricedKey !== null) unpriced.add(cost.unpricedKey);
    } else {
      totals.nano += cost.nano;
      totals.writeNano += cost.writeNano;
      entry.nano += cost.nano;
      totals.unpricedWebSearch += cost.unpricedWebSearch;
      for (const gap of r.usageGaps) totals.usageGaps[gap] += 1;
    }
  }
  totals.unpriced = [...unpriced].sort();
  totals.models = { ...totals.models };
  return totals;
}

export function isComplete(t: CostTotals): boolean {
  return (
    t.unpricedResponses === 0 &&
    t.missingUsage === 0 &&
    t.unpricedWebSearch === 0 &&
    USAGE_GAPS.every((gap) => t.usageGaps[gap] === 0)
  );
}

export function hitRate(t: TokenCounts): number | null {
  const denom = t.input + t.cache_read + t.cache_write_5m + t.cache_write_1h;
  return denom === 0 ? null : t.cache_read / denom;
}

export type CoverageStatus = 'ok' | 'partial' | 'mismatch' | 'none';
export interface Reconciliation {
  computed_usd: number;
  reported_usd: number;
  coverage: number;
  status: 'ok' | 'partial' | 'mismatch';
}

export function reconcile(computedNano: number, cs: CostStateEvent | null): Reconciliation | null {
  if (cs === null || !(cs.totalCostUSD > 0)) return null;
  const reportedNano = cs.totalCostUSD * 1e9;
  const coverage = ratio(computedNano / reportedNano);
  const status = coverage < 0.9 ? 'partial' : coverage > 1.01 ? 'mismatch' : 'ok';
  return { computed_usd: usd(computedNano), reported_usd: usd(reportedNano), coverage, status };
}

export function unverifiedModels(t: CostTotals, table: PricingTable): string[] {
  return Object.keys(t.models)
    .filter((m) => lookupModel(table, m)?.verified === false)
    .sort();
}
