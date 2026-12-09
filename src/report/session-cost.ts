import { z } from 'zod';
import {
  COST_BASIS,
  hitRate,
  isComplete,
  minutes,
  ratio,
  reconcile,
  sumResponses,
  usd,
  type CostTotals,
} from '../cost.js';
import { allResponses, transcriptsOf, type Session, type Transcript } from '../ledger.js';
import { branchLabel, projectLabel } from '../labels.js';
import type { Resolved } from '../resolve.js';
import { costWarnings, CostBasisSchema, dataWarnings, ResolvedSchema, TokenCountsSchema, W, type ReportContext } from './common.js';
import { byString } from '../order.js';
import { USAGE_GAPS } from '../types.js';

const MAX_SUBAGENTS = 20;
const MAX_TOOLS = 10;

const nullableUsd = z.number().nullable();
const nullableRatio = z.number().nullable();

export const SessionCostSchema = z
  .object({
    session_id: z.string(),
    resolved: ResolvedSchema.nullable(),
    project: z.string().nullable(),
    branch: z.string().nullable(),
    branch_count: z.number().int(),
    title: z.string().nullable().optional(),
    start: z.string().nullable(),
    end: z.string().nullable(),
    wall_minutes: z.number().nullable(),
    active_minutes: z.number(),
    human_turns: z.number().int(),
    include_subagents: z.boolean(),
    cost_usd: z.number(),
    cost_complete: z.boolean(),
    unpriced_models: z.array(z.string()),
    tokens: TokenCountsSchema,
    models: z.array(
      z
        .object({
          model: z.string(),
          responses: z.number().int(),
          unpriced_responses: z.number().int(),
          tokens: TokenCountsSchema,
          cost_usd: nullableUsd,
        })
        .strict(),
    ),
    main: z.object({ responses: z.number().int(), cost_usd: z.number(), share: nullableRatio }).strict(),
    subagents: z.array(
      z
        .object({
          agent_id: z.string(),
          agent_type: z.string().nullable(),
          model: z.string().nullable(),
          spawn_depth: z.number().int().nullable(),
          responses: z.number().int(),
          cost_usd: z.number(),
          share: nullableRatio,
        })
        .strict(),
    ),
    subagents_other: z
      .object({ count: z.number().int(), responses: z.number().int(), cost_usd: z.number(), share: nullableRatio })
      .strict()
      .nullable(),
    cache: z
      .object({
        hit_rate: nullableRatio,
        write_cost_usd: z.number(),
        write_cost_share: nullableRatio,
        write_5m_tokens: z.number().int(),
        write_1h_tokens: z.number().int(),
      })
      .strict(),
    top_tools: z.array(z.object({ name: z.string(), calls: z.number().int(), errors: z.number().int() }).strict()),
    compactions: z.number().int(),
    reconciliation: z
      .object({
        computed_usd: z.number(),
        reported_usd: z.number(),
        coverage: z.number(),
        status: z.enum(['ok', 'partial', 'mismatch']),
      })
      .strict()
      .nullable(),
    shared_responses: z.number().int(),
    cost_basis: CostBasisSchema,
    warnings: z.array(z.string()),
  })
  .strict();
export type SessionCostResult = z.infer<typeof SessionCostSchema>;

/** The first record's branch, and how many distinct branches the session's owned responses show. */
export function sessionBranch(s: Session): { branch: string | null; branchCount: number } {
  const first = s.main.summary.firstGitBranch;
  const seen = new Set<string>();
  if (first !== null) seen.add(first);
  for (const r of allResponses(s, true)) if (r.gitBranch !== null) seen.add(r.gitBranch);
  return { branch: first, branchCount: seen.size };
}

function dominantModel(t: Transcript): string | null {
  if (t.metaModel !== null) return t.metaModel;
  const counts = new Map<string, number>();
  for (const r of t.owned) counts.set(r.model, (counts.get(r.model) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  for (const [model, n] of [...counts].sort((a, b) => byString(a[0], b[0]))) {
    if (n > bestCount) {
      best = model;
      bestCount = n;
    }
  }
  return best;
}

function topTools(ts: Transcript[], limit: number): SessionCostResult['top_tools'] {
  const stats = new Map<string, { calls: number; errors: number }>();
  for (const t of ts) {
    const failed = new Set(t.summary.toolResults.filter((r) => r.isError).map((r) => r.toolUseId));
    for (const r of t.owned) {
      for (const call of r.toolCalls) {
        const entry = stats.get(call.name) ?? { calls: 0, errors: 0 };
        entry.calls += 1;
        if (failed.has(call.toolUseId)) entry.errors += 1;
        stats.set(call.name, entry);
      }
    }
  }
  return [...stats]
    .map(([name, v]) => ({ name, calls: v.calls, errors: v.errors }))
    .sort((a, b) => b.calls - a.calls || byString(a.name, b.name))
    .slice(0, limit);
}

function modelRows(totals: CostTotals): SessionCostResult['models'] {
  return Object.entries(totals.models)
    .map(([model, m]) => ({
      model,
      responses: m.responses,
      unpriced_responses: m.unpricedResponses,
      tokens: m.tokens,
      nano: m.responses === m.unpricedResponses ? null : m.nano,
    }))
    .sort((a, b) => {
      if (a.nano === null || b.nano === null) {
        if (a.nano !== b.nano) return a.nano === null ? 1 : -1;
      } else if (a.nano !== b.nano) {
        return b.nano - a.nano;
      }
      return byString(a.model, b.model);
    })
    .map(({ nano, ...rest }) => ({ ...rest, cost_usd: nano === null ? null : usd(nano) }));
}

/** How many subagents and tools a result lists; a smaller limit keeps a result within the size cap. */
export interface SessionCostLimits {
  subagents: number;
  tools: number;
}
export const SESSION_COST_LIMITS: SessionCostLimits = { subagents: MAX_SUBAGENTS, tools: MAX_TOOLS };

export function buildSessionCost(
  s: Session,
  p: { includeSubagents: boolean },
  ctx: ReportContext,
  extra: { resolved: Resolved | null; title: string | null },
  limits: SessionCostLimits = SESSION_COST_LIMITS,
): SessionCostResult {
  const ts = transcriptsOf(s, p.includeSubagents);
  const totals = sumResponses(allResponses(s, p.includeSubagents), ctx.pricing);
  // Reconciliation always compares Claude Code's reported cost with main plus every subagent.
  const full = p.includeSubagents ? totals : sumResponses(allResponses(s, true), ctx.pricing);
  const reconciliation = reconcile(full.nano, s.main.summary.costState);
  const share = (nano: number): number | null => (totals.nano === 0 ? null : ratio(nano / totals.nano));

  const mainTotals = sumResponses(s.main.owned, ctx.pricing);
  const subs = p.includeSubagents
    ? s.subagents
        .map((t) => ({ t, nano: sumResponses(t.owned, ctx.pricing).nano }))
        .sort((a, b) => b.nano - a.nano || byString(a.t.agentId ?? '', b.t.agentId ?? ''))
    : [];
  const listed = subs.slice(0, limits.subagents);
  const rest = subs.slice(limits.subagents);

  const start = s.start;
  const end = s.end;
  const wallMs = start !== null && end !== null ? Date.parse(end) - Date.parse(start) : Number.NaN;

  const warnings = [...dataWarnings(ts), ...costWarnings(totals, ctx.pricing, ctx.overrideInvalid)];
  if (reconciliation?.status === 'partial') {
    // The clauses point at this result's unpriced_models and warnings, and, without subagents, at
    // the subagent responses the reconciliation counts but this result leaves out.
    const subagentTotals = p.includeSubagents ? null : sumResponses(s.subagents.flatMap((t) => t.owned), ctx.pricing);
    warnings.push(
      W.partial(reconciliation.coverage, {
        unpriced: totals.unpricedResponses > 0 || totals.missingUsage > 0 || totals.unpricedWebSearch > 0,
        lowerBound: USAGE_GAPS.some((gap) => totals.usageGaps[gap] > 0),
        subagentsLeftOut: subagentTotals !== null && !isComplete(subagentTotals),
      }),
    );
  }
  if (reconciliation?.status === 'mismatch') warnings.push(W.mismatch(reconciliation.coverage));

  const sb = sessionBranch(s);
  const result: SessionCostResult = {
    session_id: s.id,
    resolved: extra.resolved,
    project: projectLabel(s.project, ctx.labels, ctx.fp),
    branch: branchLabel(sb.branch, ctx.labels, ctx.fp),
    branch_count: sb.branchCount,
    start,
    end,
    wall_minutes: Number.isFinite(wallMs) ? minutes(wallMs) : null,
    active_minutes: minutes(s.main.summary.turnDurationsMs.reduce((n, ms) => n + ms, 0)),
    human_turns: s.main.summary.humanTurns.length,
    include_subagents: p.includeSubagents,
    cost_usd: usd(totals.nano),
    cost_complete: isComplete(totals),
    unpriced_models: totals.unpriced,
    tokens: totals.tokens,
    models: modelRows(totals),
    main: { responses: mainTotals.responses, cost_usd: usd(mainTotals.nano), share: share(mainTotals.nano) },
    subagents: listed.map(({ t, nano }) => ({
      agent_id: t.agentId ?? '',
      agent_type: t.agentType,
      model: dominantModel(t),
      spawn_depth: t.spawnDepth,
      responses: t.owned.length,
      cost_usd: usd(nano),
      share: share(nano),
    })),
    subagents_other:
      rest.length === 0
        ? null
        : {
            count: rest.length,
            responses: rest.reduce((n, { t }) => n + t.owned.length, 0),
            cost_usd: usd(rest.reduce((n, r) => n + r.nano, 0)),
            share: share(rest.reduce((n, r) => n + r.nano, 0)),
          },
    cache: {
      hit_rate: ((h) => (h === null ? null : ratio(h)))(hitRate(totals.tokens)),
      write_cost_usd: usd(totals.writeNano),
      write_cost_share: share(totals.writeNano),
      write_5m_tokens: totals.tokens.cache_write_5m,
      write_1h_tokens: totals.tokens.cache_write_1h,
    },
    top_tools: topTools(ts, limits.tools),
    compactions: s.main.summary.compactions.length,
    reconciliation,
    shared_responses: ts.reduce((n, t) => n + t.sharedDropped, 0),
    cost_basis: COST_BASIS,
    warnings,
  };
  if (ctx.labels === 'full') result.title = extra.title;
  return result;
}
