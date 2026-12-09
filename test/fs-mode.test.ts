import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// chmod fails with the code in `failWith` while it is set; every call and its path are recorded.
const chmodMock = vi.hoisted(() => ({ failWith: null as string | null, paths: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    chmod: async (...args: Parameters<typeof real.chmod>): Promise<void> => {
      chmodMock.paths.push(String(args[0]));
      if (chmodMock.failWith !== null) throw Object.assign(new Error('chmod refused'), { code: chmodMock.failWith });
      await real.chmod(...args);
    },
  };
});

const { makePrivateDir, restrictMode } = await import('../src/fs-mode.js');
const { loadOrCreateSalt } = await import('../src/fingerprint.js');
const { createMemoryLogger } = await import('../src/log.js');
const { CACHE_FILE, createDiskStore } = await import('../src/cache.js');
const { createFingerprinter } = await import('../src/fingerprint.js');
const { fileSummary } = await import('./helpers.js');

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  chmodMock.failWith = null;
  chmodMock.paths.length = 0;
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-mode-'));
  roots.push(dir);
  return dir;
}
const mode = (path: string): number => statSync(path).mode & 0o777;

describe('restrictMode', () => {
  it('logs a mode it could not set and goes on, for any error but ENOENT', async () => {
    const file = join(tmp(), 'f');
    writeFileSync(file, 'x');
    const log = createMemoryLogger();
    for (const code of ['EPERM', 'EROFS', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EIO']) {
      chmodMock.failWith = code;
      await expect(restrictMode(file, 0o600, log)).resolves.toBeUndefined();
    }
    expect(log.lines).toEqual(Array.from({ length: 6 }, () => 'agent-ledger mode_not_set'));
    chmodMock.failWith = 'ENOENT';
    await expect(restrictMode(file, 0o600, log)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('makePrivateDir', () => {
  it('normalizes the path first and sets 0700 only on the dirs it created, never on an existing parent', async () => {
    const root = tmp();
    mkdirSync(join(root, 'a'));
    chmodSync(root, 0o755);
    chmodSync(join(root, 'a'), 0o755);
    const log = createMemoryLogger();
    await makePrivateDir(`${root}/missing/../cfg`, log);
    await makePrivateDir(`${root}/a/missing/../../cfg2/`, log);
    await makePrivateDir(`${root}/a/missing/../deep/er`, log);
    expect(mode(root)).toBe(0o755);
    expect(mode(join(root, 'a'))).toBe(0o755);
    expect(existsSync(join(root, 'missing'))).toBe(false);
    expect(existsSync(join(root, 'a', 'missing'))).toBe(false);
    for (const dir of ['cfg', 'cfg2', 'a/deep', 'a/deep/er']) expect(mode(join(root, dir))).toBe(0o700);
    expect(chmodMock.paths.sort()).toEqual([join(root, 'a/deep'), join(root, 'a/deep/er'), join(root, 'cfg'), join(root, 'cfg2')].sort());
    expect(log.lines).toEqual([]);
  });
});

describe('loadOrCreateSalt and the cache when chmod fails', () => {
  it('reads a valid salt without any chmod, so a chmod that fails with EROFS does not matter', async () => {
    const dir = join(tmp(), 'cfg');
    mkdirSync(dir);
    const valid = 'ef'.repeat(32);
    writeFileSync(join(dir, 'salt'), `${valid}\n`);
    chmodSync(dir, 0o755);
    chmodMock.failWith = 'EROFS';
    const log = createMemoryLogger();
    expect((await loadOrCreateSalt(dir, log)).toString('hex')).toBe(valid);
    expect(chmodMock.paths).toEqual([]);
    expect(log.lines).toEqual([]);
    expect(readdirSync(dir)).toEqual(['salt']);
  });

  it('still creates a salt when chmod fails with ENOTSUP, and logs each mode it could not set', async () => {
    const dir = join(tmp(), 'new', 'cfg');
    chmodMock.failWith = 'ENOTSUP';
    const log = createMemoryLogger();
    const salt = await loadOrCreateSalt(dir, log);
    expect(salt).toHaveLength(32);
    expect(chmodMock.paths.length).toBeGreaterThan(0);
    expect(log.lines).toEqual(chmodMock.paths.map(() => 'agent-ledger mode_not_set'));
    expect(readdirSync(dir)).toEqual(['salt']);
    chmodMock.failWith = null;
    expect((await loadOrCreateSalt(dir, createMemoryLogger())).equals(salt)).toBe(true);
  });

  it('still writes the cache when chmod fails with ENOTSUP', async () => {
    const cacheDir = join(tmp(), 'new', 'cache');
    chmodMock.failWith = 'ENOTSUP';
    const log = createMemoryLogger();
    const store = await createDiskStore({
      cacheDir,
      fp: createFingerprinter(Buffer.alloc(32, 3)),
      parser: { name: 'claude-code', version: 1 },
      logger: log,
    });
    store.set('/x/y.jsonl', 1, 2, fileSummary());
    await store.flush();
    expect(existsSync(join(cacheDir, CACHE_FILE))).toBe(true);
    expect(log.lines.length).toBeGreaterThan(0);
    expect(new Set(log.lines)).toEqual(new Set(['agent-ledger mode_not_set']));
  });
});
