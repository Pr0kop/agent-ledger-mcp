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
export type Resolution =
  | { ok: true; session: Session; resolved: Resolved | null; warnings: string[] }
  | { ok: false; error: string };

// Neutral on purpose: the later session may be this one after /clear or /resume, or a second
// session running in the same project, so the result cannot say which one the caller means.
export const STALE_ENV_WARNING =
  '"current" is the session the server started with, and another session in this project has later activity: pass an explicit session id if you mean a different one';

/** The input without control characters, as code points. */
function visible(input: string): string[] {
  return Array.from(input.replace(/\p{Cc}/gu, ''));
}

/** The input as it may appear in an error sentence: no control characters, at most 64 characters. */
function echo(input: string): string {
  return visible(input).slice(0, ECHO_MAX).join('');
}

const listed = (sessions: Session[]): string =>
  sessions
    .slice(0, LISTED_MATCHES)
    .map((s) => s.id.slice(0, LISTED_ID_CHARS))
    .join(', ');

function resolveCurrent(ledger: Ledger, ctx: { sessionIdEnv: string | null; cwd: string }): Resolution {
  const fromEnv = ctx.sessionIdEnv === null ? undefined : ledger.byId.get(ctx.sessionIdEnv);
  if (fromEnv !== undefined) {
    // The id is read once at server start; after /clear or /resume the server may keep running
    // in a newer session of the same project.
    const newer = ledger.sessions.some((s) => s.projectDir === fromEnv.projectDir && s.main.mtimeMs > fromEnv.main.mtimeMs);
    return {
      ok: true,
      session: fromEnv,
      resolved: { input: 'current', session_id: fromEnv.id, method: 'env' },
      warnings: newer ? [STALE_ENV_WARNING] : [],
    };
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
    warnings: [],
  };
}

export function resolveSession(
  ledger: Ledger,
  input: string,
  ctx: { sessionIdEnv: string | null; cwd: string },
): Resolution {
  const query = input.toLowerCase();
  if (query === 'current') return resolveCurrent(ledger, ctx);
  const found = (session: Session): Resolution => ({ ok: true, session, resolved: null, warnings: [] });
  // Whole ids come first: an id shorter than the prefix minimum still resolves, and an id that
  // differs from another only in case is found by its exact spelling.
  const exact = ledger.byId.get(input);
  if (exact !== undefined) return found(exact);
  const shown = echo(query);
  const caseless = ledger.sessions.filter((s) => s.id.toLowerCase() === query);
  const [one] = caseless;
  if (caseless.length === 1 && one !== undefined) return found(one);
  if (caseless.length > 1) {
    return {
      ok: false,
      error: `Session id "${shown}" matches ${caseless.length} sessions that differ only in case (${listed(caseless)}): pass the id with its exact case.`,
    };
  }
  if (visible(query).length < MIN_PREFIX) {
    return {
      ok: false,
      error: `Session id "${shown}" is too short: use at least ${MIN_PREFIX} characters of the id, or "current".`,
    };
  }
  const matches = ledger.sessions.filter((s) => s.id.toLowerCase().startsWith(query));
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) return found(only);
  if (matches.length === 0) {
    return { ok: false, error: `No session matches "${shown}". Call list_sessions to find session ids.` };
  }
  return {
    ok: false,
    error: `Session id "${shown}" matches ${matches.length} sessions (${listed(matches)}): use a longer prefix.`,
  };
}
