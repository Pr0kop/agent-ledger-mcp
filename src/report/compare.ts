import { z } from 'zod';
import { COST_BASIS, hitRate, isComplete, sumResponses } from '../cost.js';
import { allResponses, type Session } from '../ledger.js';
import { DEFAULT_LOOP_OPTIONS, sessionFindings } from '../loops.js';
import type { Resolved } from '../resolve.js';
import { CostBasisSchema, costWarnings, ResolvedSchema, type ReportContext } from './common.js';

export const CAVEAT = 'one run per side proves little: agent runs are non-deterministic';
const MIN_SESSIONS_FOR_NO_CAVEAT = 3;

export interface Stat {
  mean: number | null;
  median: number | null;
  min: number | null;
  max: number | null;
}

/** Unrounded; the median of an even count is the mean of the middle two. */
export function stat(values: number[]): Stat {
  if (values.length === 0) return { mean: null, median: null, min: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return {
    mean: values.reduce((n, v) => n + v, 0) / values.length,
    median,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
  };
}

const StatSchema = z
  .object({
    mean: z.number().nullable(),
    median: z.number().nullable(),
    min: z.number().nullable(),
    max: z.number().nullable(),
  })
  .strict();
const SideSchema = z
  .object({
    sessions: z.number().int(),
    session_ids: z.array(z.string()),
    cost_usd: StatSchema,
    responses: StatSchema,
    tool_calls: StatSchema,
    cache_hit_rate: StatSchema,
    subagent_share: StatSchema,
    loop_findings: StatSchema,
  })
  .strict();
const DeltaSchema = z
  .object({ mean_abs: z.number().nullable(), median_abs: z.number().nullable(), mean_pct: z.number().nullable() })
  .strict();

export const CompareSchema = z
  .object({
    a: SideSchema,
    b: SideSchema,
    delta: z
      .object({
        cost_usd: DeltaSchema,
        responses: DeltaSchema,
        tool_calls: DeltaSchema,
        cache_hit_rate: DeltaSchema,
        subagent_share: DeltaSchema,
        loop_findings: DeltaSchema,
      })
      .strict(),
    caveat: z.string().nullable(),
    cost_complete: z.boolean(),
    unpriced_models: z.array(z.string()),
    resolved: z.array(ResolvedSchema),
    cost_basis: CostBasisSchema,
    warnings: z.array(z.string()),
  })
  .strict();
export type CompareResult = z.infer<typeof CompareSchema>;

type Metric = 'cost_usd' | 'responses' | 'tool_calls' | 'cache_hit_rate' | 'subagent_share' | 'loop_findings';
type Raw = Record<Metric, Stat>;

const rounder = (decimals: number) => {
  const f = 10 ** decimals;
  return (x: number | null): number | null => (x === null ? null : Math.round(x * f) / f);
};
const round6 = rounder(6);
const round4 = rounder(4);
const roundFor = (m: Metric): ((x: number | null) => number | null) => (m === 'cost_usd' ? round6 : round4);

function rawSide(sessions: Session[], ctx: ReportContext): Raw {
  const cost: number[] = [];
  const responses: number[] = [];
  const toolCalls: number[] = [];
  const hit: number[] = [];
  const share: number[] = [];
  const loops: number[] = [];
  for (const s of sessions) {
    const all = allResponses(s, true);
    const totals = sumResponses(all, ctx.pricing);
    const subNano = sumResponses(
      s.subagents.flatMap((t) => t.owned),
      ctx.pricing,
    ).nano;
    cost.push(totals.nano / 1e9);
    responses.push(all.length);
    toolCalls.push(all.reduce((n, r) => n + r.toolCalls.length, 0));
    const h = hitRate(totals.tokens);
    if (h !== null) hit.push(h);
    if (totals.nano > 0) share.push(subNano / totals.nano);
    loops.push(sessionFindings(s, { ...DEFAULT_LOOP_OPTIONS, includeSubagents: true }, ctx.pricing).length);
  }
  return {
    cost_usd: stat(cost),
    responses: stat(responses),
    tool_calls: stat(toolCalls),
    cache_hit_rate: stat(hit),
    subagent_share: stat(share),
    loop_findings: stat(loops),
  };
}

function roundStat(m: Metric, s: Stat): Stat {
  const r = roundFor(m);
  return { mean: r(s.mean), median: r(s.median), min: r(s.min), max: r(s.max) };
}

function side(sessions: Session[], raw: Raw): z.infer<typeof SideSchema> {
  return {
    sessions: sessions.length,
    session_ids: sessions.map((s) => s.id),
    cost_usd: roundStat('cost_usd', raw.cost_usd),
    responses: roundStat('responses', raw.responses),
    tool_calls: roundStat('tool_calls', raw.tool_calls),
    cache_hit_rate: roundStat('cache_hit_rate', raw.cache_hit_rate),
    subagent_share: roundStat('subagent_share', raw.subagent_share),
    loop_findings: roundStat('loop_findings', raw.loop_findings),
  };
}

function delta(m: Metric, a: Stat, b: Stat): z.infer<typeof DeltaSchema> {
  const r = roundFor(m);
  const diff = (x: number | null, y: number | null): number | null => (x === null || y === null ? null : y - x);
  const pct = a.mean === null || b.mean === null || a.mean === 0 ? null : (b.mean - a.mean) / a.mean;
  return { mean_abs: r(diff(a.mean, b.mean)), median_abs: r(diff(a.median, b.median)), mean_pct: round4(pct) };
}

export function buildCompare(a: Session[], b: Session[], ctx: ReportContext, resolved: Resolved[]): CompareResult {
  const rawA = rawSide(a, ctx);
  const rawB = rawSide(b, ctx);
  const totals = sumResponses([...a, ...b].flatMap((s) => allResponses(s, true)), ctx.pricing);
  const change = (m: Metric): z.infer<typeof DeltaSchema> => delta(m, rawA[m], rawB[m]);
  return {
    a: side(a, rawA),
    b: side(b, rawB),
    // Spelled out, so the compiler checks that every metric has its delta.
    delta: {
      cost_usd: change('cost_usd'),
      responses: change('responses'),
      tool_calls: change('tool_calls'),
      cache_hit_rate: change('cache_hit_rate'),
      subagent_share: change('subagent_share'),
      loop_findings: change('loop_findings'),
    },
    caveat: a.length < MIN_SESSIONS_FOR_NO_CAVEAT || b.length < MIN_SESSIONS_FOR_NO_CAVEAT ? CAVEAT : null,
    cost_complete: isComplete(totals),
    unpriced_models: totals.unpriced,
    resolved,
    cost_basis: COST_BASIS,
    warnings: costWarnings(totals, ctx.pricing, ctx.overrideInvalid),
  };
}

