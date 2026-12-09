import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decodeCursor,
  E_CURSOR,
  E_INTERNAL,
  encodeCursor,
  fail,
  fitPage,
  MAX_RESULT_BYTES,
  ok,
  queryKey,
  shortenToFit,
} from '../src/tools/result.js';

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

interface Page {
  p: string[];
}
interface Call {
  page: string[];
  next: number | null;
  truncated: boolean;
}

/** A build callback whose size depends only on the page, recording every call. */
function recorder(): { build: (page: string[], next: number | null, truncated: boolean) => Page; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    build: (page, next, truncated) => {
      calls.push({ page: [...page], next, truncated });
      return { p: page };
    },
  };
}

/** Five items of multibyte text; the first four together build a result of exactly MAX_RESULT_BYTES. */
function boundaryItems(): string[] {
  const items = Array.from({ length: 5 }, (_, i) => `${i}${'ż'.repeat(1000)}`);
  const missing = MAX_RESULT_BYTES - bytes({ p: items.slice(0, 4) });
  items[0] = `${items[0]!}${'a'.repeat(missing)}`;
  return items;
}

describe('constants', () => {
  it('fixes the cap and the error sentences', () => {
    expect(MAX_RESULT_BYTES).toBe(8192);
    expect(E_INTERNAL).toBe(
      'Internal error while reading transcripts. Run "node dist/cli.js doctor" in the plugin directory for counts of what failed.',
    );
    expect(E_CURSOR).toBe('The cursor is invalid or belongs to a different query: repeat the call without cursor.');
  });
});

describe('ok and fail', () => {
  it('ok() puts the same JSON in text and structuredContent', () => {
    const result = { b: 1, a: 'zażółć', list: [1, null], nested: { x: true } };
    const res = ok(result);
    expect(res.structuredContent).toBe(result);
    expect(res.content).toEqual([{ type: 'text', text: JSON.stringify(result) }]);
    expect(res.isError).toBeUndefined();
    const text = (res.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toEqual(result);
  });

  it('fail() returns only the sentence, flagged as an error', () => {
    expect(fail('Do this next.')).toEqual({ content: [{ type: 'text', text: 'Do this next.' }], isError: true });
  });
});

describe('fitPage', () => {
  it('fitPage trims a page to the byte cap and resumes after it', () => {
    const items = boundaryItems();
    expect(bytes({ p: items.slice(0, 4) })).toBe(MAX_RESULT_BYTES);
    expect(bytes({ p: items })).toBeGreaterThan(MAX_RESULT_BYTES);
    // Measured in UTF-16 units, all five items would fit: only a byte count trims them.
    expect(JSON.stringify({ p: items }).length).toBeLessThan(MAX_RESULT_BYTES);

    const first = recorder();
    const res = fitPage(items, 0, 5, first.build);
    expect(res.p).toEqual(items.slice(0, 4));
    expect(first.calls.at(-1)).toEqual({ page: items.slice(0, 4), next: 4, truncated: true });
    expect(first.calls[0]).toEqual({ page: items, next: null, truncated: false });

    const rest = recorder();
    expect(fitPage(items, 4, 5, rest.build).p).toEqual([items[4]]);
    expect(rest.calls).toEqual([{ page: [items[4]], next: null, truncated: false }]);
  });

  it('keeps a page of exactly the cap untrimmed and points next at the remaining items', () => {
    const items = boundaryItems();
    const r = recorder();
    expect(fitPage(items, 0, 4, r.build).p).toEqual(items.slice(0, 4));
    expect(r.calls).toEqual([{ page: items.slice(0, 4), next: 4, truncated: false }]);
  });

  it('pages by limit without trimming small items', () => {
    const items = ['a', 'b', 'c', 'd', 'e'];
    const r = recorder();
    expect(fitPage(items, 1, 2, r.build).p).toEqual(['b', 'c']);
    expect(r.calls).toEqual([{ page: ['b', 'c'], next: 3, truncated: false }]);
    const last = recorder();
    expect(fitPage(items, 3, 2, last.build).p).toEqual(['d', 'e']);
    expect(last.calls).toEqual([{ page: ['d', 'e'], next: null, truncated: false }]);
  });

  it('returns a single item above the cap alone', () => {
    const items = ['x'.repeat(MAX_RESULT_BYTES + 100), 'y', 'z'];
    const trimmed = recorder();
    expect(fitPage(items, 0, 3, trimmed.build).p).toEqual([items[0]]);
    expect(trimmed.calls.at(-1)).toEqual({ page: [items[0]], next: 1, truncated: true });
    const alone = recorder();
    expect(fitPage(items, 0, 1, alone.build).p).toEqual([items[0]]);
    expect(alone.calls).toEqual([{ page: [items[0]], next: 1, truncated: false }]);
  });

  it('returns an empty last page for an offset past the end', () => {
    const r = recorder();
    expect(fitPage(['a', 'b'], 2, 5, r.build).p).toEqual([]);
    expect(fitPage(['a', 'b'], 9, 5, r.build).p).toEqual([]);
    expect(r.calls).toEqual([
      { page: [], next: null, truncated: false },
      { page: [], next: null, truncated: false },
    ]);
  });
});

describe('cursors', () => {
  it('cursor round-trips and rejects another query or garbage', () => {
    const key = queryKey({ project: 'alpha' });
    const other = queryKey({ project: 'beta' });
    const cursor = encodeCursor(40, key);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(cursor, 'base64url').toString('utf8')).toBe(`{"o":40,"q":"${key}"}`);
    expect(decodeCursor(cursor, key)).toBe(40);
    expect(decodeCursor(encodeCursor(0, key), key)).toBe(0);
    expect(decodeCursor(cursor, other)).toBeNull();

    const raw = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');
    for (const bad of [
      '',
      'garbage',
      '!!!!',
      raw('not json'),
      raw('[40]'),
      raw('null'),
      raw(`{"o":-1,"q":"${key}"}`),
      raw(`{"o":1.5,"q":"${key}"}`),
      raw(`{"o":"40","q":"${key}"}`),
      raw(`{"o":40}`),
      raw(`{"q":"${key}"}`),
      raw(`{"o":40,"q":"${key}","x":1}`),
      raw(`{"o":40,"q":"${other}"}`),
      raw(`{"o":${Number.MAX_SAFE_INTEGER + 2},"q":"${key}"}`),
    ]) {
      expect(decodeCursor(bad, key), bad).toBeNull();
    }
  });

  it('builds the query key from every parameter except cursor and limit', () => {
    const expected = createHash('sha256').update('{"a":1,"b":"x"}').digest('hex').slice(0, 8);
    expect(queryKey({ b: 'x', a: 1 })).toBe(expected);
    expect(queryKey({ a: 1, b: 'x', cursor: 'abc', limit: 50 })).toBe(expected);
    expect(queryKey({ a: 1, b: 'x', c: undefined })).toBe(expected);
    expect(queryKey({ a: 1, b: 'y' })).not.toBe(expected);
    expect(queryKey({ a: 1, b: 'x', since: '2026-12-01' })).not.toBe(expected);
    expect(queryKey({ a: 1 })).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('shortenToFit', () => {
  const sized = (n: number) => ({ pad: 'x'.repeat(n), warnings: [] as string[] });

  it('returns the first build untouched when it fits', () => {
    const cuts: number[] = [];
    const r = shortenToFit((cut) => (cuts.push(cut), sized(100)), 5, () => 'shortened');
    expect(r.warnings).toEqual([]);
    expect(cuts).toEqual([0]);
  });

  it('cuts one more entry per try until the result, warning included, fits', () => {
    const cuts: number[] = [];
    const r = shortenToFit((cut) => (cuts.push(cut), sized(MAX_RESULT_BYTES + 1000 - cut * 300)), 10, (cut) => `shortened by ${cut}`);
    expect(bytes(r)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const last = cuts[cuts.length - 1]!;
    // The warning names the cut of the try that is returned.
    expect(r.warnings).toEqual([`shortened by ${last}`]);
    expect(cuts).toEqual(Array.from({ length: last + 1 }, (_, i) => i));
    // The try before did not fit with the warning.
    expect(bytes({ ...sized(MAX_RESULT_BYTES + 1000 - (last - 1) * 300), warnings: [`shortened by ${last - 1}`] })).toBeGreaterThan(
      MAX_RESULT_BYTES,
    );
  });

  it('keeps the most shortened try, with the warning, when nothing more can be cut', () => {
    const cuts: number[] = [];
    const r = shortenToFit((cut) => (cuts.push(cut), sized(MAX_RESULT_BYTES * 2)), 3, () => 'shortened');
    expect(cuts).toEqual([0, 1, 2, 3]);
    expect(r.warnings).toEqual(['shortened']);
  });
});
