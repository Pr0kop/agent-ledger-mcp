import { z } from 'zod';
import {
  hitRate,
  isComplete,
  minutes,
  ratio,
  reconcile,
  sumResponses,
  usd,
  type CostTotals,
} from '../cost.js';
import { branchLabel, labelMatches, projectLabel } from '../labels.js';
import { allResponses, type Ledger, type Session } from '../ledger.js';
import { DEFAULT_LOOP_OPTIONS, sessionFindings } from '../loops.js';
import type { ResponseEvent } from '../types.js';
import { CostBasisSchema, costWarnings, TokenCountsSchema, W, type ReportContext } from './common.js';
import { sessionBranch } from './session-cost.js';

export interface ListParams {
  project?: string;
  branch?: string;
  since?: string;
  until?: string;
  sortBy: 'cost' | 'start' | 'duration';
}

export const ListRowSchema = z
  .object({
    session_id: z.string(),
    project: z.string().nullable(),
    branch: z.string().nullable(),
    branch_count: z.number().int(),
    title: z.string().nullable().optional(),
    start: z.string().nullable(),
    wall_minutes: z.number().nullable(),
    active_minutes: z.number(),
    models: z.array(z.string()),
    cost_usd: z.number(),
    branch_cost_usd: z.number().optional(),
    cost_complete: z.boolean(),
    coverage_status: z.enum(['ok', 'partial', 'mismatch', 'none']),
    subagents: z.number().int(),
    loop_findings: z.number().int(),
  })
  .strict();
export type ListRow = z.infer<typeof ListRowSchema>;

export const ListTotalsSchema = z
  .object({
    sessions: z.number().int(),
    cost_usd: z.number(),
    cost_complete: z.boolean(),
    unpriced_models: z.array(z.string()),
    tokens: TokenCountsSchema,
    cache_hit_rate: z.number().nullable(),
    subagent_share: z.number().nullable(),
  })
  .strict();
export type ListTotals = z.infer<typeof ListTotalsSchema>;

export const ListSessionsSchema = z
  .object({
    rows: z.array(ListRowSchema),
    totals: ListTotalsSchema,
    next_cursor: z.string().nullable(),
    truncated_by_size: z.boolean(),
    cost_basis: CostBasisSchema,
    warnings: z.array(z.string()),
  })
  .strict();
export type ListSessionsResult = z.infer<typeof ListSessionsSchema>;

export const E_DATE = 'since and until must be ISO dates such as 2026-12-01 or 2026-12-01T10:00:00Z.';

const DAY_MS = 86_400_000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The UTC midnight of a calendar date, or null when the date does not exist (2026-02-30). */
function dayStart(y: string, m: string, d: string): number | null {
  const ms = Date.UTC(Number(y), Number(m) - 1, Number(d));
  const back = new Date(ms);
  const same =
    back.getUTCFullYear() === Number(y) && back.getUTCMonth() === Number(m) - 1 && back.getUTCDate() === Number(d);
  return same ? ms : null;
}

/** Epoch ms of a `since` or `until` value; a date-only `until` is the next UTC midnight. Null when invalid. */
export function parseDateBound(value: string, kind: 'since' | 'until'): number | null {
  const day = DATE_ONLY.exec(value);
  if (day !== null) {
    const ms = dayStart(day[1]!, day[2]!, day[3]!);
    if (ms === null) return null;
    return kind === 'until' ? ms + DAY_MS : ms;
  }
  const time = DATE_TIME.exec(value);
  if (time === null || dayStart(time[1]!, time[2]!, time[3]!) === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Matched {
  s: Session;
  main: ResponseEvent[];
  subs: ResponseEvent[];
  totals: CostTotals;
  wallMs: number | null;
  startMs: number | null;
}

function wallOf(s: Session): number | null {
  if (s.start === null || s.end === null) return null;
  const ms = Date.parse(s.end) - Date.parse(s.start);
  return Number.isFinite(ms) ? ms : null;
}

export function buildListSessions(
  ledger: Ledger,
  p: ListParams,
  ctx: ReportContext,
):
  | { ok: true; rows: ListRow[]; totals: ListTotals; warnings: string[] }
  | { ok: false; error: string } {
  const since = p.since === undefined ? null : parseDateBound(p.since, 'since');
  const until = p.until === undefined ? null : parseDateBound(p.until, 'until');
  if ((p.since !== undefined && since === null) || (p.until !== undefined && until === null)) {
    return { ok: false, error: E_DATE };
  }
  const branchFilter = p.branch;
  const onBranch = (r: ResponseEvent): boolean =>
    branchFilter === undefined || labelMatches(branchFilter, r.gitBranch, 'branch', ctx.labels, ctx.fp);

  const matched: Matched[] = [];
  for (const s of ledger.sessions) {
    if (p.project !== undefined && !labelMatches(p.project, s.project, 'project', ctx.labels, ctx.fp)) continue;
    const startMs = s.start === null ? Number.NaN : Date.parse(s.start);
    const hasStart = Number.isFinite(startMs);
    if ((since !== null || until !== null) && !hasStart) continue;
    if (since !== null && startMs < since) continue;
    if (until !== null && startMs >= until) continue;
    const main = s.main.owned.filter(onBranch);
    const subs = s.subagents.flatMap((t) => t.owned).filter(onBranch);
    if (branchFilter !== undefined && main.length + subs.length === 0) continue;
    matched.push({
      s,
      main,
      subs,
      totals: sumResponses([...main, ...subs], ctx.pricing),
      wallMs: wallOf(s),
      startMs: hasStart ? startMs : null,
    });
  }

  const key = (m: Matched): number | null => {
    if (p.sortBy === 'cost') return m.totals.nano;
    if (p.sortBy === 'duration') return m.wallMs;
    return m.startMs;
  };
  matched.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka !== kb) {
      if (ka === null) return 1;
      if (kb === null) return -1;
      return kb - ka;
    }
    return byString(a.s.id, b.s.id);
  });

  const rows: ListRow[] = matched.map((m) => {
    const all = allResponses(m.s, true);
    const whole = branchFilter === undefined ? m.totals : sumResponses(all, ctx.pricing);
    const sb = sessionBranch(m.s);
    const reconciliation = reconcile(whole.nano, m.s.main.summary.costState);
    const row: ListRow = {
      session_id: m.s.id,
      project: projectLabel(m.s.project, ctx.labels, ctx.fp),
      branch: branchLabel(sb.branch, ctx.labels, ctx.fp),
      branch_count: sb.branchCount,
      start: m.s.start,
      wall_minutes: m.wallMs === null ? null : minutes(m.wallMs),
      active_minutes: minutes(m.s.main.summary.turnDurationsMs.reduce((n, ms) => n + ms, 0)),
      models: [...new Set(all.map((r) => r.model))].sort(byString),
      cost_usd: usd(whole.nano),
      cost_complete: isComplete(whole),
      coverage_status: reconciliation === null ? 'none' : reconciliation.status,
      subagents: m.s.subagents.length,
      loop_findings: sessionFindings(m.s, { ...DEFAULT_LOOP_OPTIONS, includeSubagents: true }, ctx.pricing).length,
    };
    if (branchFilter !== undefined) row.branch_cost_usd = usd(m.totals.nano);
    return row;
  });

  const totals = sumResponses(
    matched.flatMap((m) => [...m.main, ...m.subs]),
    ctx.pricing,
  );
  const subNano = matched.reduce((n, m) => n + sumResponses(m.subs, ctx.pricing).nano, 0);
  const rate = hitRate(totals.tokens);
  const warnings: string[] = [];
  if (ledger.sessions.length === 0) warnings.push(W.noData);
  warnings.push(...costWarnings(totals, ctx.pricing, ctx.overrideInvalid));

  return {
    ok: true,
    rows,
    totals: {
      sessions: matched.length,
      cost_usd: usd(totals.nano),
      cost_complete: isComplete(totals),
      unpriced_models: totals.unpriced,
      tokens: totals.tokens,
      cache_hit_rate: rate === null ? null : ratio(rate),
      subagent_share: totals.nano === 0 ? null : ratio(subNano / totals.nano),
    },
    warnings,
  };
}

