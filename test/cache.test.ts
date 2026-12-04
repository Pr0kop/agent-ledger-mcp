import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { appendFile, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFixture, type ResponseSpec, type Step } from '../eval/generator.js';
import { CACHE_FILE, createDiskStore } from '../src/cache.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createLedgerProvider, loadLedger } from '../src/ledger.js';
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

  it('writes the file with mode 0600 inside a 0700 dir', async () => {
    const cacheDir = join(tmp(), 'nested', 'cache');
    const a = await store(cacheDir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await a.s.flush();
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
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
    expect(existsSync(dir)).toBe(true);
  });

  it('logs a write failure instead of throwing', async () => {
    const base = tmp();
    const notADir = join(base, 'file');
    writeFileSync(notADir, 'x');
    const a = await store(notADir);
    a.s.set('/x/y.jsonl', 1, 2, summary());
    await expect(a.s.flush()).resolves.toBeUndefined();
    expect(a.logger.lines).toEqual(['agent-ledger cache_write_failed']);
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
