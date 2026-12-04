import type { Ledger, Session } from './ledger.js';

export const MIN_PREFIX = 6;

const ECHO_MAX = 64;
const LISTED_MATCHES = 5;
const LISTED_ID_CHARS = 8;

export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

export interface Resolved {
  input: 'current';
  session_id: string;
  method: 'env' | 'latest_in_project';
}
export type Resolution = { ok: true; session: Session; resolved: Resolved | null } | { ok: false; error: string };

/** The input as it may appear in an error sentence: no control characters, at most 64 characters. */
function echo(input: string): string {
  return Array.from(input.replace(/\p{Cc}/gu, ''))
    .slice(0, ECHO_MAX)
    .join('');
}

function resolveCurrent(ledger: Ledger, ctx: { sessionIdEnv: string | null; cwd: string }): Resolution {
  const fromEnv = ctx.sessionIdEnv === null ? undefined : ledger.byId.get(ctx.sessionIdEnv);
  if (fromEnv !== undefined) {
    return { ok: true, session: fromEnv, resolved: { input: 'current', session_id: fromEnv.id, method: 'env' } };
  }
  const projectDir = encodeProjectDir(ctx.cwd);
  let newest: Session | undefined;
  for (const s of ledger.sessions) {
    if (s.projectDir !== projectDir) continue;
    if (
      newest === undefined ||
      s.main.mtimeMs > newest.main.mtimeMs ||
      (s.main.mtimeMs === newest.main.mtimeMs && s.id < newest.id)
    ) {
      newest = s;
    }
  }
  if (newest === undefined) {
    return {
      ok: false,
      error:
        'Could not resolve "current": no session matches CLAUDE_CODE_SESSION_ID and no sessions exist for this working directory. Pass a session id from list_sessions.',
    };
  }
  return {
    ok: true,
    session: newest,
    resolved: { input: 'current', session_id: newest.id, method: 'latest_in_project' },
  };
}

export function resolveSession(
  ledger: Ledger,
  input: string,
  ctx: { sessionIdEnv: string | null; cwd: string },
): Resolution {
  const query = input.toLowerCase();
  if (query === 'current') return resolveCurrent(ledger, ctx);
  const shown = echo(query);
  if (query.length < MIN_PREFIX) {
    return {
      ok: false,
      error: `Session id "${shown}" is too short: use at least ${MIN_PREFIX} characters of the id, or "current".`,
    };
  }
  const exact = ledger.sessions.find((s) => s.id.toLowerCase() === query);
  if (exact !== undefined) return { ok: true, session: exact, resolved: null };
  const matches = ledger.sessions.filter((s) => s.id.toLowerCase().startsWith(query));
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) return { ok: true, session: only, resolved: null };
  if (matches.length === 0) {
    return { ok: false, error: `No session matches "${shown}". Call list_sessions to find session ids.` };
  }
  const listed = matches
    .slice(0, LISTED_MATCHES)
    .map((s) => s.id.slice(0, LISTED_ID_CHARS))
    .join(', ');
  return {
    ok: false,
    error: `Session id "${shown}" matches ${matches.length} sessions (${listed}): use a longer prefix.`,
  };
}
