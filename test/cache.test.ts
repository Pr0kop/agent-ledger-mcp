import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFixture, type ResponseSpec, type Step } from '../eval/generator.js';
import { CACHE_FILE, createDiskStore } from '../src/cache.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createLedgerProvider, createMemoryStore, loadLedger, type SummaryStore } from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import type { FileSummary } from '../src/types.js';

const fp = createFingerprinter(Buffer.alloc(32, 1));
const parser = { name: claudeCodeAdapter.name, version: claudeCodeAdapter.version };
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-cache-'));
  roots.push(dir);
  return dir;
}

const SID_A = 'aaaa0000-0000-4000-8000-000000000001';
const SID_B = 'bbbb0000-0000-4000-8000-000000000002';
const resp = (extra: Partial<ResponseSpec> = {}): Step => ({ response: { model: 'claude-opus-5-5', ...extra } });

function store(cacheDir: string, f = fp, logger = createMemoryLogger()) {
  return createDiskStore({ cacheDir, fp: f, parser, logger }).then((s) => ({ s, logger }));
}

function summary(): FileSummary {
  return {
    v: 1,
    firstTs: '2026-11-01T10:00:00.000Z',
    lastTs: null,
    firstCwdBasename: 'proj',
    firstGitBranch: null,
    version: null,
    responses: [],
    toolResults: [],
    humanTurns: [],
    turnDurationsMs: [],
    compactions: [],
    costState: null,
    stats: {
      lines: 1,
      malformed: 0,
      truncatedLast: false,
      syntheticLines: 0,
      recordTypes: {},
      missingFields: {},
      unknownUsageKeys: {},
      usageMismatch: 0,
      iterationTypes: {},
    },
  };
}

async function loadWith(claudeDir: string, cacheDir: string, f = fp) {
  const { s, logger } = await store(cacheDir, f);
  const ledger = await loadLedger({ claudeDir, fp: f, adapter: claudeCodeAdapter, store: s, logger });
  return { ledger, logger };
}

describe('disk cache', () => {
  it('round-trips a summary and hits on equal size and mtime', async () => {
    const dir = tmp();
    const a = await store(dir);
    a.s.set('/x/y.jsonl', 10, 20, summary());
    await a.s.flush();
    const b = await store(dir);
    expect(b.s.get('/x/y.jsonl', 10, 20)).toEqual(summary());
    expect(a.logger.lines).toEqual([]);
    expect(b.logger.lines).toEqual([]);
  });

  it('misses when size or mtime changes', async () => {
    const dir = tmp();
    const a = await store(dir);
    a.s.set('/x/y.jsonl', 10, 20, summary());
    await a.s.flush();
    const b = await store(dir);
    expect(b.s.get('/x/y.jsonl', 11, 20)).toBeUndefined();
    expect(b.s.get('/x/y.jsonl', 10, 21)).toBeUndefined();
    expect(b.s.get('/x/other.jsonl', 10, 20)).toBeUndefined();
  });

  it('a second ledger load is served from the cache', async () => {
    const root = tmp();
    const cacheDir = join(tmp(), 'cache');
    const fixture = await writeFixture(root, {
      seed: 71,
      sessions: [
        { id: SID_A, project: 'proj', main: [resp(), resp()] },
        { id: SID_B, project: 'proj', main: [resp()], subagents: [{ id: 'a1', agentType: 'x', model: 'claude-opus-5-5', steps: [resp()] }] },
      ],
    });
    const first = await loadWith(fixture.claudeDir, cacheDir);
    const files = first.ledger.stats.mainFiles + first.ledger.stats.subagentFiles;
    expect(first.ledger.stats.parsed).toBe(files);
    const second = await loadWith(fixture.claudeDir, cacheDir);
    expect(second.ledger.stats.cacheHits).toBe(files);
    expect(second.ledger.stats.parsed).toBe(0);
    expect(second.ledger.sessions.map((s) => s.main.owned.length)).toEqual(first.ledger.sessions.map((s) => s.main.owned.length));
  });

  it('writes the file with mode 0600 inside the 0700 dirs it creates', async () => {
    const cacheDir = join(tmp(), 'nested', 'cache');
    const a = await store(cacheDir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await a.s.flush();
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(cacheDir)).mode & 0o777).toBe(0o700);
    expect(statSync(join(cacheDir, CACHE_FILE)).mode & 0o777).toBe(0o600);
  });

  it('stores no paths, titles or content', async () => {
    const root = tmp();
    const cacheDir = join(tmp(), 'cache');
    const fixture = await writeFixture(root, {
      seed: 72,
      sessions: [
        {
          id: SID_A,
          title: true,
          main: [{ human: 'string' }, resp({ thinking: true, text: true, tools: [{ name: 'Read' }, { name: 'Bash', error: 'boom' }] }), resp()],
        },
      ],
    });
    await loadWith(fixture.claudeDir, cacheDir);
    const bytes = readFileSync(join(cacheDir, CACHE_FILE), 'utf8').toLowerCase();
    const checked = ['prompt', 'input', 'output', 'error', 'path', 'title', 'text', 'thinking', 'desc'];
    const forbidden = fixture.canaries.filter((c) => checked.includes(c.kind));
    expect(forbidden.length).toBeGreaterThan(0);
    for (const c of forbidden) expect(bytes).not.toContain(c.value.toLowerCase());
    expect(bytes).not.toContain(root.toLowerCase());
    const branch = fixture.canaries.filter((c) => c.kind === 'branch');
    expect(branch.length).toBeGreaterThan(0);
    expect(branch.some((c) => bytes.includes(c.value.toLowerCase()))).toBe(true);
  });

  it('resets on corrupt JSON and on a different salt and logs cache_reset', async () => {
    const dir = tmp();
    const a = await store(dir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await a.s.flush();

    const other = createFingerprinter(Buffer.alloc(32, 2));
    const salted = await store(dir, other);
    expect(salted.logger.lines).toEqual(['agent-ledger cache_reset']);
    expect(salted.s.get('/x/y.jsonl', 1, 2)).toBeUndefined();

    writeFileSync(join(dir, CACHE_FILE), '{ not json');
    const corrupt = await store(dir);
    expect(corrupt.logger.lines).toEqual(['agent-ledger cache_reset']);
    expect(corrupt.s.get('/x/y.jsonl', 1, 2)).toBeUndefined();

    writeFileSync(join(dir, CACHE_FILE), JSON.stringify({ format: 2, salt_id: fp.saltId, parser: 'x', entries: {} }));
    expect((await store(dir)).logger.lines).toEqual(['agent-ledger cache_reset']);
  });

  it('resets on a different parser version alone and logs cache_reset', async () => {
    const dir = tmp();
    const a = await store(dir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await a.s.flush();
    const doc = JSON.parse(readFileSync(join(dir, CACHE_FILE), 'utf8')) as { parser: string };
    expect(doc.parser).toBe(`claude-code@${claudeCodeAdapter.version}`);
    // Same format, salt id and entries: only the parser tag differs.
    writeFileSync(join(dir, CACHE_FILE), JSON.stringify({ ...doc, parser: 'claude-code@1' }));
    const old = await store(dir);
    expect(old.logger.lines).toEqual(['agent-ledger cache_reset']);
    expect(old.s.get('/x/y.jsonl', 1, 2)).toBeUndefined();
  });

  it('logs cache_reset when the cache file exists but cannot be read, and starts empty', async () => {
    const dir = tmp();
    mkdirSync(join(dir, CACHE_FILE));
    const a = await store(dir);
    expect(a.logger.lines).toEqual(['agent-ledger cache_reset']);
    expect(a.s.get('/x/y.jsonl', 1, 2)).toBeUndefined();
    // A missing cache dir or file is a normal first start.
    expect((await store(join(tmp(), 'none'))).logger.lines).toEqual([]);
  });

  it('prunes entries of deleted files', async () => {
    const root = tmp();
    const cacheDir = join(tmp(), 'cache');
    const fixture = await writeFixture(root, {
      seed: 73,
      sessions: [
        { id: SID_A, project: 'proj', main: [resp()] },
        { id: SID_B, project: 'proj', main: [resp()] },
      ],
    });
    await loadWith(fixture.claudeDir, cacheDir);
    const count = (): number => Object.keys((JSON.parse(readFileSync(join(cacheDir, CACHE_FILE), 'utf8')) as { entries: object }).entries).length;
    expect(count()).toBe(2);
    await rm(fixture.sessions[1]!.mainPath);
    await loadWith(fixture.claudeDir, cacheDir);
    expect(count()).toBe(1);
  });

  it('prunes a deleted file on a later flush of the same store', async () => {
    const root = tmp();
    const cacheDir = join(tmp(), 'cache');
    const fixture = await writeFixture(root, {
      seed: 74,
      sessions: [
        { id: SID_A, project: 'proj', main: [resp()] },
        { id: SID_B, project: 'proj', main: [resp()] },
      ],
    });
    const { s, logger } = await store(cacheDir);
    const o = { claudeDir: fixture.claudeDir, fp, adapter: claudeCodeAdapter, store: s, logger };
    await loadLedger(o);
    const keys = (): string[] => Object.keys((JSON.parse(readFileSync(join(cacheDir, CACHE_FILE), 'utf8')) as { entries: object }).entries);
    const deletedKey = fp.key(fixture.sessions[1]!.mainPath);
    expect(keys()).toContain(deletedKey);
    await rm(fixture.sessions[1]!.mainPath);
    await loadLedger(o);
    expect(keys()).toHaveLength(1);
    expect(keys()).not.toContain(deletedKey);
  });

  it('re-parses a growing file and counts the completed response once', async () => {
    const root = tmp();
    const cacheDir = join(tmp(), 'cache');
    const fixture = await writeFixture(root, {
      seed: 75,
      sessions: [{ id: SID_A, project: 'proj', headRecords: false, main: [resp({ id: 'msg_live_0001', text: true, tools: [{ name: 'Read' }, { name: 'Bash' }] })] }],
    });
    const mainPath = fixture.sessions[0]!.mainPath;
    const full = await readFile(mainPath, 'utf8');
    const lines = full.split('\n').filter((l) => l !== '');
    const assistantIdx = lines.map((l, i) => ((JSON.parse(l) as { type?: string }).type === 'assistant' ? i : -1)).filter((i) => i >= 0);
    expect(assistantIdx.length).toBe(3);
    const cut = assistantIdx[1]! + 1;
    const partial = `${lines.slice(0, cut).join('\n')}\n`;
    const rest = `${lines.slice(cut).join('\n')}\n`;
    await writeFile(mainPath, partial);
    await utimes(mainPath, new Date('2026-11-01T10:00:05.000Z'), new Date('2026-11-01T10:00:05.000Z'));

    const { s, logger } = await store(cacheDir);
    const provider = createLedgerProvider({ claudeDir: fixture.claudeDir, fp, adapter: claudeCodeAdapter, store: s, logger });
    const first = await provider.get();
    const t1 = first.sessions[0]!.main;
    expect(t1.owned).toHaveLength(1);
    expect(t1.owned[0]!.toolCalls).toHaveLength(1);

    await appendFile(mainPath, rest);
    await utimes(mainPath, new Date('2026-11-01T10:00:09.000Z'), new Date('2026-11-01T10:00:09.000Z'));
    const second = await provider.get();
    expect(second.stats.parsed).toBe(1);
    const t2 = second.sessions[0]!.main;
    expect(t2.owned).toHaveLength(1);
    expect(t2.owned[0]!.toolCalls).toHaveLength(2);
    expect(t2.owned[0]!.usage).toEqual({ input: 10, output: 10, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
  });

  it('two stores flushing concurrently leave a valid file', async () => {
    const dir = tmp();
    const a = await store(dir);
    const b = await store(dir);
    for (let i = 0; i < 50; i++) {
      a.s.set(`/a/${i}.jsonl`, i, i, summary());
      b.s.set(`/b/${i}.jsonl`, i, i, summary());
    }
    await Promise.all([a.s.flush(), b.s.flush()]);
    const parsed = JSON.parse(await readFile(join(dir, CACHE_FILE), 'utf8')) as { format: number; entries: Record<string, unknown> };
    expect(parsed.format).toBe(1);
    expect(Object.keys(parsed.entries)).toHaveLength(50);
    expect(a.logger.lines).toEqual([]);
    expect(b.logger.lines).toEqual([]);
    expect(readdirSync(dir)).toEqual([CACHE_FILE]);
  });

  it('logs a write failure instead of throwing', async () => {
    const base = tmp();
    const notADir = join(base, 'file');
    writeFileSync(notADir, 'x');
    const a = await store(notADir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await expect(a.s.flush()).resolves.toBeUndefined();
    expect(a.logger.lines).toEqual(['agent-ledger cache_write_failed']);
    expect(readdirSync(base)).toEqual(['file']);
  });

  it('removes its temp file when the rename fails', async () => {
    const dir = tmp();
    // A non-empty directory where the cache file belongs: the temp file is written, the rename fails.
    mkdirSync(join(dir, CACHE_FILE, 'blocker'), { recursive: true });
    const a = await store(dir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await a.s.flush();
    expect(a.logger.lines).toEqual(['agent-ledger cache_reset', 'agent-ledger cache_write_failed']);
    expect(readdirSync(dir)).toEqual([CACHE_FILE]);
  });

  it('removes temp files older than 10 minutes when a store is created, and only those', async () => {
    const dir = tmp();
    const old = `${CACHE_FILE}.123.abcdef012345.tmp`;
    const fresh = `${CACHE_FILE}.124.abcdef012345.tmp`;
    const unrelated = ['other.tmp', `${CACHE_FILE}.x.tmp`, `${CACHE_FILE}.125.abcdef.tmp.keep`];
    for (const name of [old, fresh, ...unrelated]) writeFileSync(join(dir, name), 'x');
    const eleven = new Date(Date.now() - 11 * 60 * 1000);
    await utimes(join(dir, old), eleven, eleven);
    for (const name of unrelated) await utimes(join(dir, name), eleven, eleven);
    const a = await store(dir);
    expect(readdirSync(dir).sort()).toEqual([fresh, ...unrelated].sort());
    expect(a.logger.lines).toEqual([]);
  });

  it('leaves the mode of an existing cache dir as it is (it may be a shared directory)', async () => {
    const dir = join(tmp(), 'wide');
    await mkdir(dir);
    await chmod(dir, 0o755);
    const a = await store(dir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await a.s.flush();
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    expect(statSync(join(dir, CACHE_FILE)).mode & 0o777).toBe(0o600);
  });

  it('drops entries whose summary has the wrong shape and re-parses them', async () => {
    const root = tmp();
    const cacheDir = join(tmp(), 'cache');
    const fixture = await writeFixture(root, {
      seed: 76,
      sessions: [{ id: SID_A, project: 'proj', main: [resp(), resp()] }],
    });
    await loadWith(fixture.claudeDir, cacheDir);
    const file = join(cacheDir, CACHE_FILE);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, { summary: unknown }> };
    for (const entry of Object.values(doc.entries)) entry.summary = {};
    writeFileSync(file, JSON.stringify(doc));

    // Dropping a damaged entry is silent: the file is simply parsed again.
    const reader = await store(cacheDir);
    expect(reader.logger.lines).toEqual([]);
    const again = await loadWith(fixture.claudeDir, cacheDir);
    expect(again.ledger.stats.parsed).toBe(1);
    expect(again.ledger.stats.cacheHits).toBe(0);
    expect(again.ledger.sessions[0]!.main.owned).toHaveLength(2);
    const fixed = JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, { summary: { v: number; responses: unknown[] } }> };
    const summaries = Object.values(fixed.entries).map((e) => e.summary);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.v).toBe(1);
    expect(summaries[0]!.responses).toHaveLength(2);
  });
});

describe('cache entry validation', () => {
  async function cachedEntry(seed: number): Promise<{ claudeDir: string; cacheDir: string; file: string; doc: CacheDoc }> {
    const root = tmp();
    const cacheDir = join(tmp(), 'cache');
    const fixture = await writeFixture(root, {
      seed,
      sessions: [{ id: SID_A, project: 'proj', main: [resp({ tools: [{ name: 'Read' }, { name: 'Bash', error: 'x' }] }), resp()] }],
    });
    await loadWith(fixture.claudeDir, cacheDir);
    const file = join(cacheDir, CACHE_FILE);
    return { claudeDir: fixture.claudeDir, cacheDir, file, doc: JSON.parse(readFileSync(file, 'utf8')) as CacheDoc };
  }
  interface CacheDoc {
    parser: string;
    entries: Record<string, { summary: Record<string, unknown> & { responses: Record<string, unknown>[]; toolResults: unknown[] } }>;
  }
  const only = (doc: CacheDoc) => Object.values(doc.entries)[0]!.summary;

  const damage: [string, (s: ReturnType<typeof only>) => void][] = [
    ['a null response', (s) => s.responses.push(null as unknown as Record<string, unknown>)],
    ['a response without msgId', (s) => delete s.responses[0]!.msgId],
    ['a usage with a text count', (s) => (s.responses[0]!.usage = { ...(s.responses[0]!.usage as object), input: 'x' })],
    ['a fractional token count', (s) => (s.responses[0]!.usage = { ...(s.responses[0]!.usage as object), output: 1.5 })],
    ['toolCalls that is not a list', (s) => (s.responses[0]!.toolCalls = {})],
    ['an unknown usage gap', (s) => (s.responses[0]!.usageGaps = ['bogus'])],
    ['a response without usageGaps (written before the field existed)', (s) => delete s.responses[0]!.usageGaps],
    ['a tool result without toolUseId', (s) => s.toolResults.push({ isError: false, errorFingerprint: null })],
    ['a text turn duration', (s) => (s.turnDurationsMs = ['5'])],
    ['stats without iterationTypes', (s) => delete (s.stats as Record<string, unknown>).iterationTypes],
    ['a cost-state without modelUsage', (s) => (s.costState = { totalCostUSD: 1 })],
  ];

  for (const [name, mutate] of damage) {
    it(`drops an entry with ${name} and parses the file again`, async () => {
      const c = await cachedEntry(77);
      mutate(only(c.doc));
      writeFileSync(c.file, JSON.stringify(c.doc));
      const again = await loadWith(c.claudeDir, c.cacheDir);
      expect(again.ledger.stats).toMatchObject({ parsed: 1, cacheHits: 0 });
      expect(again.ledger.sessions[0]!.main.owned).toHaveLength(2);
      expect(again.logger.lines.filter((l) => !l.startsWith('agent-ledger ledger_loaded'))).toEqual([]);
    });
  }

  it('re-parses an entry of the previous parser version that lacks a field added since', async () => {
    const c = await cachedEntry(78);
    for (const r of only(c.doc).responses) delete r.usageGaps;
    delete (only(c.doc).stats as Record<string, unknown>).iterationTypes;
    writeFileSync(c.file, JSON.stringify({ ...c.doc, parser: `claude-code@${claudeCodeAdapter.version - 1}` }));
    const again = await loadWith(c.claudeDir, c.cacheDir);
    expect(again.logger.lines[0]).toBe('agent-ledger cache_reset');
    expect(again.ledger.stats).toMatchObject({ parsed: 1, cacheHits: 0 });
    expect(again.ledger.sessions[0]!.main.owned.every((r) => Array.isArray(r.usageGaps))).toBe(true);
    const rewritten = JSON.parse(readFileSync(c.file, 'utf8')) as CacheDoc;
    expect(rewritten.parser).toBe(`claude-code@${claudeCodeAdapter.version}`);
    expect(only(rewritten).responses.every((r) => Array.isArray(r.usageGaps))).toBe(true);
  });

  it('rebuilds once without the cache when building from cached summaries still fails, and logs cache_reset', async () => {
    const root = tmp();
    const fixture = await writeFixture(root, { seed: 79, sessions: [{ id: SID_A, project: 'proj', main: [resp()] }] });
    const inner = createMemoryStore();
    let poisoned = true;
    const broken: SummaryStore = {
      get: (path, size, mtimeMs) => {
        const hit = inner.get(path, size, mtimeMs);
        return hit !== undefined && poisoned ? { ...hit, responses: [null as unknown as FileSummary['responses'][number]] } : hit;
      },
      set: (...args) => inner.set(...args),
      clear: () => {
        poisoned = false;
        inner.clear();
      },
      flush: () => Promise.resolve(),
    };
    const logger = createMemoryLogger();
    const o = { claudeDir: fixture.claudeDir, fp, adapter: claudeCodeAdapter, store: broken, logger };
    await loadLedger(o);
    const second = await loadLedger(o);
    expect(second.stats).toMatchObject({ parsed: 1, cacheHits: 0 });
    expect(second.sessions[0]!.main.owned).toHaveLength(1);
    expect(logger.lines.filter((l) => !l.startsWith('agent-ledger ledger_loaded'))).toEqual(['agent-ledger cache_reset']);
  });

  it('does not rebuild when the failure did not come from a cached summary', async () => {
    const root = tmp();
    const fixture = await writeFixture(root, { seed: 80, sessions: [{ id: SID_A, project: 'proj', main: [resp()] }] });
    const store: SummaryStore = {
      get: () => {
        throw new Error('store broke /secret/path');
      },
      set: () => undefined,
      clear: () => undefined,
      flush: () => Promise.resolve(),
    };
    const logger = createMemoryLogger();
    await expect(loadLedger({ claudeDir: fixture.claudeDir, fp, adapter: claudeCodeAdapter, store, logger })).rejects.toThrow();
    // A store failure is not a file failure: nothing is counted or logged as unreadable.
    expect(logger.lines).toEqual([]);
  });
});

describe('cache pruning', () => {
  const entryCount = (cacheDir: string): number =>
    Object.keys((JSON.parse(readFileSync(join(cacheDir, CACHE_FILE), 'utf8')) as { entries: object }).entries).length;

  it('keeps every entry after a load that found no transcripts', async () => {
    const root = tmp();
    const cacheDir = join(tmp(), 'cache');
    const fixture = await writeFixture(root, {
      seed: 81,
      sessions: [
        { id: SID_A, project: 'proj', main: [resp()] },
        { id: SID_B, project: 'proj', main: [resp()] },
      ],
    });
    await loadWith(fixture.claudeDir, cacheDir);
    expect(entryCount(cacheDir)).toBe(2);
    const empty = join(tmp(), 'empty-claude');
    mkdirSync(join(empty, 'projects'), { recursive: true });
    await loadWith(empty, cacheDir);
    expect(entryCount(cacheDir)).toBe(2);
    await loadWith(join(tmp(), 'no-claude-dir'), cacheDir);
    expect(entryCount(cacheDir)).toBe(2);
    // The original dir still hits the cache.
    expect((await loadWith(fixture.claudeDir, cacheDir)).ledger.stats.cacheHits).toBe(2);
  });

  it('does not rewrite or prune when nothing was touched', async () => {
    const dir = tmp();
    const a = await store(dir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await a.s.flush();
    const before = statSync(join(dir, CACHE_FILE)).mtimeMs;
    const b = await store(dir);
    await b.s.flush();
    expect(b.s.get('/x/y.jsonl', 1, 2)).toEqual(summary());
    expect(statSync(join(dir, CACHE_FILE)).mtimeMs).toBe(before);
    expect(entryCount(dir)).toBe(1);
  });

  it('keeps untouched entries when the caller turns pruning off', async () => {
    const dir = tmp();
    const a = await store(dir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await a.s.flush();
    const b = await store(dir);
    b.s.set('/x/z.jsonl', 1, 2, summary());
    await b.s.flush({ prune: false });
    expect(entryCount(dir)).toBe(2);
    const c = await store(dir);
    c.s.set('/x/z.jsonl', 1, 3, summary());
    await c.s.flush();
    expect(entryCount(dir)).toBe(1);
  });
});
