import { z } from 'zod';
import { COST_BASIS, unverifiedModels, type CostTotals } from '../cost.js';
import type { Fingerprinter } from '../fingerprint.js';
import type { Transcript } from '../ledger.js';
import type { PricingTable } from '../pricing.js';
import { USAGE_GAPS, type LabelMode, type UsageGap } from '../types.js';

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
  gap: {
    iterations_multi: (n: number): string =>
      `${n} responses list more than one billed attempt or step (such as a compaction or a refusal fallback) and only their usage is priced: the cost is a lower bound`,
    iterations_other_type: (n: number): string =>
      `${n} responses list a billed step other than the message itself (such as a compaction) that is not priced: the cost is a lower bound`,
    iterations_mismatch: (n: number): string =>
      `${n} responses list billed tokens that differ from their usage and only the usage is priced: the cost is a lower bound`,
    geo_non_global: (n: number): string =>
      `${n} responses ran with a regional inference setting whose price premium is not applied: the cost is a lower bound`,
    cache_tier_unknown: (n: number): string =>
      `${n} responses wrote to a cache tier without a price and are priced as 5 minute writes: the cost is a lower bound`,
    usage_count_invalid: (n: number): string =>
      `${n} responses carry a token or web search count that is not a whole number from 0 to 1,000,000,000, and a rejected usage count is left out of the price: the cost is a lower bound`,
  } satisfies Record<UsageGap, (n: number) => string>,
  overrideInvalid: 'pricing override file is invalid and was ignored',
  /**
   * `unpriced` and `lowerBound` describe this result's own totals; `subagentsLeftOut` says that
   * subagent responses the result leaves out (include_subagents false) are unpriced or a lower bound.
   */
  partial: (c: number, more: { unpriced?: boolean; lowerBound?: boolean; subagentsLeftOut?: boolean } = {}): string =>
    [
      `computed cost is below Claude Code's reported cost (coverage ${c}): background calls do not appear in the transcript, and responses shared with an earlier session are counted there`,
      more.unpriced === true ? '; some responses are also unpriced or not counted (see unpriced_models and warnings)' : '',
      more.lowerBound === true ? '; some responses are also priced as a lower bound (see warnings)' : '',
      more.subagentsLeftOut === true
        ? '; some subagent responses, which this result leaves out, are also unpriced, not counted or a lower bound (call session_cost with include_subagents true)'
        : '',
    ].join(''),
  mismatch: (c: number): string =>
    `computed cost is above Claude Code's reported cost (coverage ${c}): the session was probably resumed or forked`,
  // One fixed sentence per combination of shortened parts; tools are cut only once no subagent is listed.
  shortened: {
    session_cost: (subagents: boolean, tools: boolean): string =>
      `the result was shortened to fit the size limit: ${
        subagents && tools
          ? 'subagents lists no subagents (all are counted in subagents_other) and top_tools lists fewer tools'
          : subagents
            ? 'subagents lists fewer subagents (the rest are counted in subagents_other)'
            : 'top_tools lists fewer tools'
      }`,
    compare_sessions: (a: boolean, b: boolean): string =>
      `the result was shortened to fit the size limit: ${
        a && b
          ? 'a.session_ids and b.session_ids list only some of the sessions of their side (a.sessions and b.sessions give the counts)'
          : a
            ? 'a.session_ids lists only some of the sessions of side a (a.sessions gives the count)'
            : 'b.session_ids lists only some of the sessions of side b (b.sessions gives the count)'
      }`,
  },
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
  for (const gap of USAGE_GAPS) if (t.usageGaps[gap] > 0) out.push(W.gap[gap](t.usageGaps[gap]));
  if (overrideInvalid) out.push(W.overrideInvalid);
  return out;
}

export interface ReportContext {
  pricing: PricingTable;
  labels: LabelMode;
  fp: Fingerprinter;
  overrideInvalid: boolean;
}
