import type { Fingerprinter } from './fingerprint.js';
import type { Transcript } from './ledger.js';
import type { TranscriptAdapter } from './parser/adapter.js';
import type { LabelMode } from './types.js';

type Kind = 'project' | 'branch';

/** `none` shows a fingerprint, `basic` and `full` the plain value; null stays null. */
export function label(kind: Kind, v: string | null, mode: LabelMode, fp: Fingerprinter): string | null {
  if (v === null) return null;
  if (mode === 'none') return `${kind === 'project' ? 'p' : 'b'}-${fp.label(kind, v)}`;
  return v;
}

export function projectLabel(v: string | null, mode: LabelMode, fp: Fingerprinter): string | null {
  return label('project', v, mode, fp);
}

export function branchLabel(v: string | null, mode: LabelMode, fp: Fingerprinter): string | null {
  return label('branch', v, mode, fp);
}

/** A filter matches the plain value or the label shown in the current mode. */
export function labelMatches(filter: string, v: string | null, kind: Kind, mode: LabelMode, fp: Fingerprinter): boolean {
  if (v === null) return false;
  return v === filter || label(kind, v, mode, fp) === filter;
}

/**
 * Reads a transcript's title at most once per path and mtime. A failed read gives null and is
 * not remembered; the error (it may carry a path) is dropped without being logged.
 */
export function createTitleReader(adapter: TranscriptAdapter): (t: Transcript) => Promise<string | null> {
  const memo = new Map<string, string | null>();
  return async (t) => {
    const key = `${t.path}\u0000${t.mtimeMs}`;
    if (memo.has(key)) return memo.get(key) ?? null;
    try {
      const title = await adapter.readTitle(t.path);
      memo.set(key, title);
      return title;
    } catch {
      return null;
    }
  };
}
