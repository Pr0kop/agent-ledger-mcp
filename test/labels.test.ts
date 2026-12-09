import { describe, expect, it, vi } from 'vitest';
import { createFingerprinter } from '../src/fingerprint.js';
import { branchLabel, createTitleReader, labelMatches, projectLabel } from '../src/labels.js';
import type { Transcript } from '../src/ledger.js';
import type { TranscriptAdapter } from '../src/parser/adapter.js';
import { transcript } from './helpers.js';

const fp = createFingerprinter(Buffer.alloc(32, 1));

function adapterWith(readTitle: TranscriptAdapter['readTitle']): TranscriptAdapter {
  return {
    name: 'test',
    version: 1,
    parseFile: () => Promise.reject(new Error('unused')),
    readTitle,
  };
}
const tr = (path: string, mtimeMs: number): Transcript => transcript([], { path, mtimeMs });

describe('labels', () => {
  it('shows plain labels in basic and full and fingerprints in none', () => {
    expect(projectLabel('alpha', 'none', fp)).toBe('p-c6f5ebbce1cb');
    expect(branchLabel('alpha', 'none', fp)).toBe('b-ed1bc46e4bbe');
    expect(projectLabel('alpha', 'basic', fp)).toBe('alpha');
    expect(projectLabel('alpha', 'full', fp)).toBe('alpha');
    expect(branchLabel('main', 'basic', fp)).toBe('main');
    expect(branchLabel(null, 'none', fp)).toBeNull();
    expect(projectLabel(null, 'basic', fp)).toBeNull();
  });

  it('matches a filter by plain value or displayed label', () => {
    expect(labelMatches('alpha', 'alpha', 'project', 'none', fp)).toBe(true);
    expect(labelMatches('p-c6f5ebbce1cb', 'alpha', 'project', 'none', fp)).toBe(true);
    expect(labelMatches('p-c6f5ebbce1cb', 'alpha', 'project', 'basic', fp)).toBe(false);
    expect(labelMatches('beta', 'alpha', 'project', 'none', fp)).toBe(false);
    expect(labelMatches('alpha', null, 'project', 'none', fp)).toBe(false);
    expect(labelMatches('b-ed1bc46e4bbe', 'alpha', 'branch', 'none', fp)).toBe(true);
    expect(labelMatches('b-ed1bc46e4bbe', 'alpha', 'project', 'none', fp)).toBe(false);
    // In full (as in basic) the label is the plain name, so only the plain name matches.
    expect(labelMatches('alpha', 'alpha', 'project', 'full', fp)).toBe(true);
    expect(labelMatches('main', 'main', 'branch', 'full', fp)).toBe(true);
    expect(labelMatches('p-c6f5ebbce1cb', 'alpha', 'project', 'full', fp)).toBe(false);
    expect(labelMatches('b-ed1bc46e4bbe', 'alpha', 'branch', 'full', fp)).toBe(false);
    expect(labelMatches('beta', 'alpha', 'project', 'full', fp)).toBe(false);
    expect(labelMatches('alpha', null, 'branch', 'full', fp)).toBe(false);
  });
});

describe('createTitleReader', () => {
  it('reads titles once per path and mtime', async () => {
    const readTitle = vi.fn((path: string) => Promise.resolve(`title of ${path}`));
    const read = createTitleReader(adapterWith(readTitle));
    expect(await read(tr('/a', 1))).toBe('title of /a');
    expect(await read(tr('/a', 1))).toBe('title of /a');
    expect(readTitle).toHaveBeenCalledTimes(1);
    await read(tr('/a', 2));
    await read(tr('/b', 1));
    expect(readTitle).toHaveBeenCalledTimes(3);
    // One entry per path: a newer mtime replaces the older one instead of adding to it.
    await read(tr('/a', 1));
    expect(readTitle).toHaveBeenCalledTimes(4);
    await read(tr('/a', 1));
    expect(readTitle).toHaveBeenCalledTimes(4);
  });

  it('memoises a null title', async () => {
    const readTitle = vi.fn(() => Promise.resolve(null));
    const read = createTitleReader(adapterWith(readTitle));
    expect(await read(tr('/a', 1))).toBeNull();
    expect(await read(tr('/a', 1))).toBeNull();
    expect(readTitle).toHaveBeenCalledTimes(1);
  });

  it('returns null when reading fails, does not memoise the failure and keeps the error out', async () => {
    const fsError = Object.assign(new Error("EACCES: permission denied, open '/secret/place/x.jsonl'"), { code: 'EACCES' });
    const readTitle = vi
      .fn<TranscriptAdapter['readTitle']>()
      .mockRejectedValueOnce(fsError)
      .mockResolvedValueOnce('later title');
    const read = createTitleReader(adapterWith(readTitle));
    const stderr = vi.spyOn(process.stderr, 'write');
    try {
      expect(await read(tr('/a', 1))).toBeNull();
      expect(await read(tr('/a', 1))).toBe('later title');
      expect(readTitle).toHaveBeenCalledTimes(2);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });
});
