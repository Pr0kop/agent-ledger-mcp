import { mkdirSync, mkdtempSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  createFingerprinter,
  loadOrCreateSalt,
  normalizeErrorText,
} from '../src/fingerprint.js';
import { createMemoryLogger } from '../src/log.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'agent-ledger-fp-'));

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

  it('two concurrent loadOrCreateSalt calls on a fresh dir return the same salt', async () => {
    const dir = join(tmp(), 'cfg');
    const [a, b] = await Promise.all([
      loadOrCreateSalt(dir, createMemoryLogger()),
      loadOrCreateSalt(dir, createMemoryLogger()),
    ]);
    expect(a.equals(b)).toBe(true);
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
