import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Config } from '../config.js';
import { COST_BASIS } from '../cost.js';
import { createTitleReader } from '../labels.js';
import type { LedgerProvider, Session } from '../ledger.js';
import { isFsError, type Logger } from '../log.js';
import type { TranscriptAdapter } from '../parser/adapter.js';
import type { ReportContext } from '../report/common.js';
import { W } from '../report/common.js';
import { buildCompare, CompareSchema, type CompareResult } from '../report/compare.js';
import { buildDetectLoops, DetectLoopsSchema, type DetectLoopsResult } from '../report/detect-loops.js';
import { buildListSessions, E_DATE, ListSessionsSchema, type ListSessionsResult } from '../report/list-sessions.js';
import {
  buildSessionCost,
  SESSION_COST_LIMITS,
  SessionCostSchema,
  type SessionCostLimits,
  type SessionCostResult,
} from '../report/session-cost.js';
import { resolveSession, type Resolved } from '../resolve.js';
import { decodeCursor, E_CURSOR, E_INTERNAL, encodeCursor, fail, fitPage, ok, queryKey, shortenToFit } from './result.js';

export const TOOL_NAMES = ['list_sessions', 'session_cost', 'detect_loops', 'compare_sessions'] as const;

export interface ToolDeps {
  ledger: LedgerProvider;
  ctx: ReportContext;
  config: Config;
  adapter: TranscriptAdapter;
  logger: Logger;
}

const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const LOOP_PAGE_SIZE = 50;
const MAX_IDS_PER_SIDE = 20;

const DESCRIPTIONS = {
  list_sessions:
    'Find Claude Code sessions by project, branch or date and get totals for the matched set, for example what a branch cost. Costs are API list-price equivalents, not what a subscription bills.',
  session_cost:
    'Break down the cost of one session by model, main agent and subagents, with cache use, top tools and a check against Claude Code\'s own figure. session_id takes a unique prefix of 6 or more characters or "current"; costs are API list-price equivalents.',
  detect_loops:
    'Find repeated tool calls, repeated errors and failing streaks in one session, with the cost they wasted. session_id takes a unique prefix of 6 or more characters or "current"; costs are API list-price equivalents.',
  compare_sessions:
    'Compare two groups of sessions, for example runs before and after a prompt or config change, by cost, responses, tool calls, cache hit rate and loops. Ids take a unique prefix of 6 or more characters or "current"; costs are API list-price equivalents.',
};

function text(name: string, max: number) {
  const message = `${name} must be a string of 1 to ${max} characters`;
  return z.string({ error: message }).min(1, { error: message }).max(max, { error: message });
}

function integer(name: string, min: number, max: number, fallback: number) {
  const message = `${name} must be an integer from ${min} to ${max}`;
  return z
    .number({ error: message })
    .int({ error: message })
    .min(min, { error: message })
    .max(max, { error: message })
    .default(fallback);
}

const sessionId = text('session_id', 100).describe('A session id, a unique prefix of 6 or more characters, or "current".');
const includeSubagents = z
  .boolean({ error: 'include_subagents must be true or false' })
  .default(true)
  .describe('Count subagent transcripts as part of the session.');
const cursorMessage = 'cursor must be the next_cursor string of a previous call';
const cursor = z
  .string({ error: cursorMessage })
  .max(200, { error: cursorMessage })
  .optional()
  .describe('next_cursor of the previous page of the same query.');

function idList(name: string) {
  const message = `${name} must be a list of 1 to ${MAX_IDS_PER_SIDE} session ids`;
  return z
    .array(text('each session id', 100), { error: message })
    .min(1, { error: message })
    .max(MAX_IDS_PER_SIDE, { error: message })
    .describe('Session ids, unique prefixes of 6 or more characters, or "current".');
}

const listShape = {
  project: text('project', 200).optional().describe('Project name (last folder of the working directory) or its label.'),
  branch: text('branch', 200).optional().describe('Git branch or its label; totals then count only responses on it.'),
  since: z.string({ error: E_DATE }).optional().describe('Sessions starting at or after this ISO date or time.'),
  until: z.string({ error: E_DATE }).optional().describe('Sessions starting before this ISO time, or on or before this date.'),
  sort_by: z
    .enum(['cost', 'start', 'duration'], { error: 'sort_by must be cost, start or duration' })
    .default('start')
    .describe('Newest, costliest or longest first.'),
  limit: integer('limit', 1, 100, 20),
  cursor,
};
const costShape = { session_id: sessionId, include_subagents: includeSubagents };
const loopsShape = {
  session_id: sessionId,
  min_repeats: integer('min_repeats', 2, 50, 3),
  window: integer('window', 2, 200, 15).describe('Window size in tool calls.'),
  include_subagents: includeSubagents,
  cursor,
};
const compareShape = { a_session_ids: idList('a_session_ids'), b_session_ids: idList('b_session_ids') };

type Args<S extends z.ZodRawShape> = z.output<z.ZodObject<S>>;

/**
 * Keeps a session_cost result within the size cap: lists fewer subagents (they move to
 * subagents_other), down to none, and then fewer top tools, one per try. `build` makes a new result.
 */
export function fitSessionCost(build: (limits?: SessionCostLimits) => SessionCostResult): SessionCostResult {
  const whole = build();
  const subagents = Math.min(whole.subagents.length, SESSION_COST_LIMITS.subagents);
  const tools = Math.min(whole.top_tools.length, SESSION_COST_LIMITS.tools);
  return shortenToFit(
    (cut) =>
      cut === 0 ? whole : build({ subagents: Math.max(0, subagents - cut), tools: tools - Math.max(0, cut - subagents) }),
    subagents + tools,
    (cut) => W.shortened.session_cost(subagents > 0, cut > subagents),
  );
}

/**
 * Keeps a compare_sessions result within the size cap: lists fewer session ids, one per try, taken
 * from the end of the side that lists more; `sessions` keeps each side's count. `whole` is not changed.
 */
export function fitCompare(whole: CompareResult): CompareResult {
  const a = whole.a.session_ids.length;
  const b = whole.b.session_ids.length;
  // How many ids each side keeps after `cut` removals, always from the side that still lists more (a first on a tie).
  const kept = (cut: number): [number, number] => {
    let keepA = a;
    let keepB = b;
    for (let i = 0; i < cut; i += 1) {
      if (keepA >= keepB) keepA -= 1;
      else keepB -= 1;
    }
    return [keepA, keepB];
  };
  return shortenToFit(
    (cut) => {
      if (cut === 0) return whole;
      const [keepA, keepB] = kept(cut);
      return {
        ...whole,
        a: { ...whole.a, session_ids: whole.a.session_ids.slice(0, keepA) },
        b: { ...whole.b, session_ids: whole.b.session_ids.slice(0, keepB) },
        warnings: [...whole.warnings],
      };
    },
    a + b,
    (cut) => {
      const [keepA, keepB] = kept(cut);
      return W.shortened.compare_sessions(keepA < a, keepB < b);
    },
  );
}

/**
 * Runs a tool handler and turns any exception into the fixed internal error sentence. The
 * exception may carry a path or transcript text in its message, so only its kind is logged.
 */
export function guardHandler<A>(
  logger: Logger,
  handler: (args: A) => CallToolResult | Promise<CallToolResult>,
): (args: A) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return await handler(args);
    } catch (error) {
      logger.event('tool_failed', { fs_error: isFsError(error) });
      return fail(E_INTERNAL);
    }
  };
}

export function registerTools(server: McpServer, d: ToolDeps): void {
  const readTitle = createTitleReader(d.adapter);
  const ids = { sessionIdEnv: d.config.sessionIdEnv, cwd: d.config.cwd };
  const withTitles = d.ctx.labels === 'full';

  server.registerTool(
    'list_sessions',
    {
      description: DESCRIPTIONS.list_sessions,
      inputSchema: listShape,
      outputSchema: ListSessionsSchema,
      annotations: ANNOTATIONS,
    },
    guardHandler(d.logger, async (args: Args<typeof listShape>) => {
      const key = queryKey({ tool: 'list_sessions', ...args });
      const offset = args.cursor === undefined ? 0 : decodeCursor(args.cursor, key);
      if (offset === null) return fail(E_CURSOR);
      const ledger = await d.ledger.get();
      const built = buildListSessions(
        ledger,
        { project: args.project, branch: args.branch, since: args.since, until: args.until, sortBy: args.sort_by },
        d.ctx,
      );
      if (!built.ok) return fail(built.error);

      // Titles are read before paging so the synchronous size check below counts them.
      const titles = new Map<string, string | null>();
      if (withTitles) {
        await Promise.all(
          built.rows.slice(offset, offset + args.limit).map(async (row) => {
            const s = ledger.byId.get(row.session_id);
            titles.set(row.session_id, s === undefined ? null : await readTitle(s.main));
          }),
        );
      }
      return ok(
        fitPage(
          built.rows,
          offset,
          args.limit,
          (page, next, truncated): ListSessionsResult => ({
            rows: withTitles ? page.map((row) => ({ ...row, title: titles.get(row.session_id) ?? null })) : page,
            totals: built.totals,
            next_cursor: next === null ? null : encodeCursor(next, key),
            truncated_by_size: truncated,
            cost_basis: COST_BASIS,
            warnings: built.warnings,
          }),
        ),
      );
    }),
  );

  server.registerTool(
    'session_cost',
    {
      description: DESCRIPTIONS.session_cost,
      inputSchema: costShape,
      outputSchema: SessionCostSchema,
      annotations: ANNOTATIONS,
    },
    guardHandler(d.logger, async (args: Args<typeof costShape>) => {
      const ledger = await d.ledger.get();
      const r = resolveSession(ledger, args.session_id, ids);
      if (!r.ok) return fail(r.error);
      const title = withTitles ? await readTitle(r.session.main) : null;
      return ok(
        fitSessionCost((limits) => {
          const result = buildSessionCost(
            r.session,
            { includeSubagents: args.include_subagents },
            d.ctx,
            { resolved: r.resolved, title },
            limits,
          );
          result.warnings.push(...r.warnings);
          return result;
        }),
      );
    }),
  );

  server.registerTool(
    'detect_loops',
    {
      description: DESCRIPTIONS.detect_loops,
      inputSchema: loopsShape,
      outputSchema: DetectLoopsSchema,
      annotations: ANNOTATIONS,
    },
    guardHandler(d.logger, async (args: Args<typeof loopsShape>) => {
      if (args.window < args.min_repeats) {
        return fail(`window (${args.window}) must be at least min_repeats (${args.min_repeats}).`);
      }
      const ledger = await d.ledger.get();
      const r = resolveSession(ledger, args.session_id, ids);
      if (!r.ok) return fail(r.error);
      // The key uses the resolved id, so a prefix and the full id share their cursors.
      const key = queryKey({
        tool: 'detect_loops',
        session_id: r.session.id,
        min_repeats: args.min_repeats,
        window: args.window,
        include_subagents: args.include_subagents,
      });
      const offset = args.cursor === undefined ? 0 : decodeCursor(args.cursor, key);
      if (offset === null) return fail(E_CURSOR);
      const whole = buildDetectLoops(
        r.session,
        { minRepeats: args.min_repeats, window: args.window, includeSubagents: args.include_subagents },
        d.ctx,
        r.resolved,
      );
      whole.warnings.push(...r.warnings);
      return ok(
        fitPage(
          whole.findings,
          offset,
          LOOP_PAGE_SIZE,
          (page, next, truncated): DetectLoopsResult => ({
            ...whole,
            findings: page,
            next_cursor: next === null ? null : encodeCursor(next, key),
            truncated_by_size: truncated,
          }),
        ),
      );
    }),
  );

  server.registerTool(
    'compare_sessions',
    {
      description: DESCRIPTIONS.compare_sessions,
      inputSchema: compareShape,
      outputSchema: CompareSchema,
      annotations: ANNOTATIONS,
    },
    guardHandler(d.logger, async (args: Args<typeof compareShape>) => {
      const ledger = await d.ledger.get();
      const resolved: Resolved[] = [];
      const seenResolved = new Set<string>();
      const resolveWarnings = new Set<string>();
      const sides: Session[][] = [];
      // Every id is resolved first; duplicates within a side are dropped before the overlap check.
      for (const inputs of [args.a_session_ids, args.b_session_ids]) {
        const unique = new Map<string, Session>();
        for (const input of inputs) {
          const r = resolveSession(ledger, input, ids);
          if (!r.ok) return fail(r.error);
          for (const w of r.warnings) resolveWarnings.add(w);
          if (!unique.has(r.session.id)) unique.set(r.session.id, r.session);
          if (r.resolved !== null) {
            const id = `${r.resolved.method}\u0000${r.resolved.session_id}`;
            if (!seenResolved.has(id)) {
              seenResolved.add(id);
              resolved.push(r.resolved);
            }
          }
        }
        sides.push([...unique.values()]);
      }
      const [a = [], b = []] = sides;
      const onB = new Set(b.map((s) => s.id));
      const both = a.find((s) => onB.has(s.id));
      if (both !== undefined) {
        return fail(`Session ${both.id} is in both a_session_ids and b_session_ids: each session can be on one side only.`);
      }
      const result = buildCompare(a, b, d.ctx, resolved);
      result.warnings.push(...resolveWarnings);
      return ok(fitCompare(result));
    }),
  );
}
