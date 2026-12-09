import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  canonicalJson,
  createFingerprinter,
  loadOrCreateSalt,
  normalizeErrorText,
} from '../src/fingerprint.js';
import { createMemoryLogger } from '../src/log.js';

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-fp-'));
  roots.push(dir);
  return dir;
}

describe('canonicalJson', () => {
  it('sorts keys recursively', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}',
    );
  });

  it('omits undefined object values and writes non-finite numbers as null', () => {
    expect(canonicalJson({ a: undefined, b: Number.NaN, c: [Infinity, undefined] })).toBe(
      '{"b":null,"c":[null,null]}',
    );
  });
});

describe('normalizeErrorText', () => {
  it('lowercases, replaces digit runs and collapses whitespace', () => {
    expect(normalizeErrorText('  Error: File   NOT found at line 42\n\tcol 7 ')).toBe(
      'error: file not found at line # col #',
    );
  });
});

describe('createFingerprinter', () => {
  it('matches known HMAC vectors for salt 0x01 x 32', () => {
    const fp = createFingerprinter(Buffer.alloc(32, 1));
    expect(fp.call('Read', { path: 'a' })).toBe('203e6f77729a');
    expect(fp.error('  Error: File   NOT found at line 42\n\tcol 7 ')).toBe('c21439cb90a7');
    expect(fp.label('project', 'alpha')).toBe('c6f5ebbce1cb');
    expect(fp.label('branch', 'alpha')).toBe('ed1bc46e4bbe');
    expect(fp.key('/tmp/x/a.jsonl')).toBe('d0833b60d40603339010b1cacd4896f0');
  });

  it('ignores key order and changes with the salt', () => {
    const a = createFingerprinter(Buffer.alloc(32, 1));
    const b = createFingerprinter(Buffer.alloc(32, 2));
    expect(a.call('Read', { x: 1, y: 2 })).toBe(a.call('Read', { y: 2, x: 1 }));
    expect(a.call('Read', { x: 1 })).not.toBe(b.call('Read', { x: 1 }));
    expect(a.saltId).toMatch(/^[0-9a-f]{8}$/);
    expect(a.saltId).not.toBe(b.saltId);
  });
});

describe('loadOrCreateSalt', () => {
  it('creates a 32 byte salt with mode 0600 in a 0700 dir and returns it again', async () => {
    const dir = join(tmp(), 'cfg');
    const first = await loadOrCreateSalt(dir, createMemoryLogger());
    expect(first).toHaveLength(32);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'salt')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, 'salt'), 'utf8')).toMatch(/^[0-9a-f]{64}\n$/);
    const second = await loadOrCreateSalt(dir, createMemoryLogger());
    expect(second.equals(first)).toBe(true);
  });

  it('concurrent loadOrCreateSalt calls on a fresh dir return the same salt and leave no temp file', async () => {
    const dir = join(tmp(), 'cfg');
    const logs = Array.from({ length: 8 }, () => createMemoryLogger());
    const salts = await Promise.all(logs.map((log) => loadOrCreateSalt(dir, log)));
    for (const salt of salts) expect(salt.equals(salts[0]!)).toBe(true);
    expect(readdirSync(dir)).toEqual(['salt']);
    expect(readFileSync(join(dir, 'salt'), 'utf8')).toBe(`${salts[0]!.toString('hex')}\n`);
    expect(logs.flatMap((l) => l.lines)).toEqual([]);
  });

  it('sets 0700 only on the dirs it creates and leaves an existing config dir as it is', async () => {
    const root = tmp();
    chmodSync(root, 0o755);
    const nested = join(root, 'a', 'b', 'cfg');
    await loadOrCreateSalt(nested, createMemoryLogger());
    for (const dir of [join(root, 'a'), join(root, 'a', 'b'), nested]) expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(root).mode & 0o777).toBe(0o755);

    const shared = join(tmp(), 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    await loadOrCreateSalt(shared, createMemoryLogger());
    expect(statSync(shared).mode & 0o777).toBe(0o755);
    expect(statSync(join(shared, 'salt')).mode & 0o777).toBe(0o600);
  });

  // Root ignores file modes, so the dir would not be read-only for it.
  it.skipIf(process.getuid?.() === 0)('uses a valid salt in a config dir it cannot write, without writing to it', async () => {
    const dir = join(tmp(), 'ro');
    mkdirSync(dir);
    const valid = 'cd'.repeat(32);
    writeFileSync(join(dir, 'salt'), `${valid}\n`, { mode: 0o600 });
    chmodSync(dir, 0o500);
    try {
      const log = createMemoryLogger();
      expect((await loadOrCreateSalt(dir, log)).toString('hex')).toBe(valid);
      expect(log.lines).toEqual([]);
      expect(statSync(dir).mode & 0o777).toBe(0o500);
      expect(readdirSync(dir)).toEqual(['salt']);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('fails without a salt when the config path is not a directory', async () => {
    const file = join(tmp(), 'plain-file');
    writeFileSync(file, 'x');
    await expect(loadOrCreateSalt(join(file, 'cfg'), createMemoryLogger())).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('replaces a salt file that stays empty past the wait, logs salt_replaced and returns what is on disk', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'salt'), '');
    const log = createMemoryLogger();
    const salt = await loadOrCreateSalt(dir, log);
    expect(log.lines).toEqual(['agent-ledger salt_replaced']);
    expect(readFileSync(join(dir, 'salt'), 'utf8')).toBe(`${salt.toString('hex')}\n`);
    expect(statSync(join(dir, 'salt')).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['salt']);
    expect((await loadOrCreateSalt(dir, createMemoryLogger())).equals(salt)).toBe(true);
  });

  it('two processes replacing a corrupt salt at once each return a valid salt and the next start agrees with the file', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'salt'), 'garbage\n');
    const [a, b] = await Promise.all([loadOrCreateSalt(dir, createMemoryLogger()), loadOrCreateSalt(dir, createMemoryLogger())]);
    const onDisk = readFileSync(join(dir, 'salt'), 'utf8').trim();
    // Each returns what it read back after its rename; the later rename wins on disk.
    expect([a.toString('hex'), b.toString('hex')]).toContain(onDisk);
    expect((await loadOrCreateSalt(dir, createMemoryLogger())).toString('hex')).toBe(onDisk);
    expect(readdirSync(dir)).toEqual(['salt']);
  });

  it('replaces a corrupt salt file and logs salt_replaced', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'salt'), 'not a salt\n');
    const log = createMemoryLogger();
    const salt = await loadOrCreateSalt(dir, log);
    expect(salt).toHaveLength(32);
    expect(log.lines).toEqual(['agent-ledger salt_replaced']);
    expect(readFileSync(join(dir, 'salt'), 'utf8')).toBe(`${salt.toString('hex')}\n`);
  });

  it('waits for a salt file that another process is still writing', async () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'salt');
    writeFileSync(file, '');
    const valid = 'ab'.repeat(32);
    setTimeout(() => writeFileSync(file, `${valid}\n`), 30);
    const log = createMemoryLogger();
    const salt = await loadOrCreateSalt(dir, log);
    expect(salt.toString('hex')).toBe(valid);
    expect(log.lines).toEqual([]);
  });
});
