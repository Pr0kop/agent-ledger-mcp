import { createHash } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { canonicalJson } from '../fingerprint.js';

/** In UTF-8 bytes of the compact JSON text. */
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

export function queryKey(params: Record<string, unknown>): string {
  const rest = Object.fromEntries(Object.entries(params).filter(([k]) => k !== 'cursor' && k !== 'limit'));
  return createHash('sha256').update(canonicalJson(rest)).digest('hex').slice(0, 8);
}

export function encodeCursor(offset: number, key: string): string {
  return Buffer.from(JSON.stringify({ o: offset, q: key }), 'utf8').toString('base64url');
}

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
  // Only the exact encoding this server issues is accepted.
  return encodeCursor(o, key) === cursor ? o : null;
}

/** `build` must return a new object per call: the warning is pushed onto its result. */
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
