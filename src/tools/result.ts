import { createHash } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { canonicalJson } from '../fingerprint.js';

/** Upper bound for the compact JSON text of a tool result, in UTF-8 bytes. */
export const MAX_RESULT_BYTES = 8192;

export const E_INTERNAL =
  'Internal error while reading transcripts. Run "node dist/cli.js doctor" in the plugin directory for counts of what failed.';
export const E_CURSOR = 'The cursor is invalid or belongs to a different query: repeat the call without cursor.';

export function ok<T extends Record<string, unknown>>(result: T): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
}

export function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** First 8 hex of sha256 over the canonical JSON of the parameters, cursor and limit left out. */
export function queryKey(params: Record<string, unknown>): string {
  const rest = Object.fromEntries(Object.entries(params).filter(([k]) => k !== 'cursor' && k !== 'limit'));
  return createHash('sha256').update(canonicalJson(rest)).digest('hex').slice(0, 8);
}

export function encodeCursor(offset: number, key: string): string {
  return Buffer.from(JSON.stringify({ o: offset, q: key }), 'utf8').toString('base64url');
}

/** The offset of a cursor made by encodeCursor for this key; null for anything else. */
export function decodeCursor(cursor: string, key: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { o, q } = parsed as { o?: unknown; q?: unknown };
  if (typeof o !== 'number' || !Number.isSafeInteger(o) || o < 0 || q !== key) return null;
  // Only the exact encoding this server issues is accepted (no extra fields, no padding tricks).
  return encodeCursor(o, key) === cursor ? o : null;
}

/**
 * Builds the result with nothing left out (`cut` 0), then with one more entry left out per try,
 * until its JSON, the warning included, fits MAX_RESULT_BYTES or `maxCut` is reached; the last try
 * is then returned. A shortened result ends with `warning(cut)`, which names what that cut left out.
 * `build` returns a new object per call.
 */
export function shortenToFit<R extends { warnings: string[] }>(
  build: (cut: number) => R,
  maxCut: number,
  warning: (cut: number) => string,
): R {
  let result = build(0);
  for (let cut = 1; cut <= maxCut && Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES; cut += 1) {
    result = build(cut);
    result.warnings.push(warning(cut));
  }
  return result;
}

/**
 * Builds the page at `offset` with at most `limit` items, then drops items from its end while the
 * result's JSON exceeds MAX_RESULT_BYTES. A single item is returned even when it alone is larger.
 */
export function fitPage<T, R>(
  items: T[],
  offset: number,
  limit: number,
  build: (page: T[], next: number | null, truncated: boolean) => R,
): R {
  const nextAfter = (length: number): number | null => (offset + length < items.length ? offset + length : null);
  let page = items.slice(offset, offset + limit);
  let truncated = false;
  let result = build(page, nextAfter(page.length), truncated);
  while (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES && page.length > 1) {
    page = page.slice(0, -1);
    truncated = true;
    result = build(page, nextAfter(page.length), truncated);
  }
  return result;
}
