import { z } from 'zod';
import { COST_BASIS, unverifiedModels, type CostTotals } from '../cost.js';
import type { Fingerprinter } from '../fingerprint.js';
import type { Transcript } from '../ledger.js';
import type { PricingTable } from '../pricing.js';
import type { LabelMode } from '../types.js';

export const TokenCountsSchema = z
  .object({
    input: z.number().int(),
    output: z.number().int(),
    cache_read: z.number().int(),
    cache_write_5m: z.number().int(),
    cache_write_1h: z.number().int(),
  })
  .strict();

export const ResolvedSchema = z
  .object({
    input: z.literal('current'),
    session_id: z.string(),
    method: z.enum(['env', 'latest_in_project']),
  })
  .strict();

export const CostBasisSchema = z.literal(COST_BASIS);

export const W = {
  malformed: (n: number): string => `${n} malformed lines were skipped`,
  shared: (n: number): string =>
    `${n} responses were already counted in an earlier session (resumed or forked) and were skipped`,
  unverified: (model: string): string => `prices for ${model} are unverified`,
  missingUsage: (n: number): string => `${n} responses have no usage and are not counted`,
  webSearch: (n: number): string => `${n} web search requests are not priced`,
  overrideInvalid: 'pricing override file is invalid and was ignored',
  partial: (c: number): string =>
    `computed cost is below Claude Code's reported cost (coverage ${c}): background calls do not appear in the transcript, and responses shared with an earlier session are counted there`,
  mismatch: (c: number): string =>
    `computed cost is above Claude Code's reported cost (coverage ${c}): the session was probably resumed or forked`,
  noData:
    'no Claude Code transcripts found under the configured directory; set AGENT_LEDGER_CLAUDE_DIR if your Claude Code config lives elsewhere',
};

export function dataWarnings(ts: Transcript[]): string[] {
  const malformed = ts.reduce((n, t) => n + t.summary.stats.malformed, 0);
  const shared = ts.reduce((n, t) => n + t.sharedDropped, 0);
  const out: string[] = [];
  if (malformed > 0) out.push(W.malformed(malformed));
  if (shared > 0) out.push(W.shared(shared));
  return out;
}

export function costWarnings(t: CostTotals, table: PricingTable, overrideInvalid: boolean): string[] {
  const out = unverifiedModels(t, table).map((m) => W.unverified(m));
  if (t.missingUsage > 0) out.push(W.missingUsage(t.missingUsage));
  if (t.unpricedWebSearch > 0) out.push(W.webSearch(t.unpricedWebSearch));
  if (overrideInvalid) out.push(W.overrideInvalid);
  return out;
}

export interface ReportContext {
  pricing: PricingTable;
  labels: LabelMode;
  fp: Fingerprinter;
  overrideInvalid: boolean;
}
