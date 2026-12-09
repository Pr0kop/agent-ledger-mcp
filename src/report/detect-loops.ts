import { z } from 'zod';
import { COST_BASIS, sumResponses, usd } from '../cost.js';
import { allResponses, transcriptsOf, type Session } from '../ledger.js';
import { sessionFindings } from '../loops.js';
import type { Resolved } from '../resolve.js';
import { CostBasisSchema, costWarnings, dataWarnings, ResolvedSchema, type ReportContext } from './common.js';

export const DetectLoopsSchema = z
  .object({
    session_id: z.string(),
    resolved: ResolvedSchema.nullable(),
    params: z
      .object({
        min_repeats: z.number().int(),
        window: z.number().int(),
        include_subagents: z.boolean(),
      })
      .strict(),
    findings: z.array(
      z
        .object({
          rule: z.enum(['R1', 'R2', 'R3']),
          tool: z.string(),
          fingerprint: z.string().nullable(),
          count: z.number().int(),
          first: z.number().int(),
          last: z.number().int(),
          transcript: z.string(),
          wasted_usd: z.number(),
        })
        .strict(),
    ),
    findings_total: z.number().int(),
    wasted_usd_total: z.number(),
    calls_analysed: z.number().int(),
    cost_complete: z.boolean(),
    unpriced_models: z.array(z.string()),
    next_cursor: z.string().nullable(),
    truncated_by_size: z.boolean(),
    cost_basis: CostBasisSchema,
    warnings: z.array(z.string()),
  })
  .strict();
export type DetectLoopsResult = z.infer<typeof DetectLoopsSchema>;

export function buildDetectLoops(
  s: Session,
  p: { minRepeats: number; window: number; includeSubagents: boolean },
  ctx: ReportContext,
  resolved: Resolved | null,
): DetectLoopsResult {
  const found = sessionFindings(s, p, ctx.pricing);
  const ts = transcriptsOf(s, p.includeSubagents);
  const callsAnalysed = ts.reduce((n, t) => n + t.owned.reduce((m, r) => m + r.toolCalls.length, 0), 0);
  // Cost is incomplete when a repeated call is unpriced, has no usage (no key then), has unpriced
  // web search or a usage gap. The warnings cover every response of the analysed transcripts.
  const complete = found.every((f) => f.wastedComplete);
  const totals = sumResponses(allResponses(s, p.includeSubagents), ctx.pricing);
  return {
    session_id: s.id,
    resolved,
    params: { min_repeats: p.minRepeats, window: p.window, include_subagents: p.includeSubagents },
    findings: found.map((f) => ({
      rule: f.rule,
      tool: f.tool,
      fingerprint: f.fingerprint,
      count: f.count,
      first: f.first,
      last: f.last,
      transcript: f.transcript,
      wasted_usd: usd(f.wastedNano),
    })),
    findings_total: found.length,
    wasted_usd_total: usd(found.reduce((n, f) => n + f.wastedNano, 0)),
    calls_analysed: callsAnalysed,
    cost_complete: complete,
    unpriced_models: [...new Set(found.flatMap((f) => f.unpriced))].sort(),
    next_cursor: null,
    truncated_by_size: false,
    cost_basis: COST_BASIS,
    warnings: [...dataWarnings(ts), ...costWarnings(totals, ctx.pricing, ctx.overrideInvalid)],
  };
}
