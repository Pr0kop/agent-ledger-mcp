import { createHash, createHmac, randomBytes } from 'node:crypto';
import { link, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePrivateDir, restrictMode } from './fs-mode.js';
import { errnoCode, type Logger } from './log.js';

export interface Fingerprinter {
  saltId: string; // first 8 hex of sha256(salt)
  call(name: string, input: unknown): string; // 12 hex
  error(text: string): string; // 12 hex over normalizeErrorText(text)
  label(kind: 'project' | 'branch', value: string): string; // 12 hex
  key(value: string): string; // 32 hex, cache keys
}

/** Canonical JSON of a value that came from JSON.parse (no functions, symbols, bigints or cycles). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    if (record[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  }
  return `{${parts.join(',')}}`;
}

export function normalizeErrorText(text: string): string {
  return text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}

export function createFingerprinter(salt: Buffer): Fingerprinter {
  const digest = (domain: string, payload: string): string =>
    createHmac('sha256', salt).update(`${domain}\u0000${payload}`).digest('hex');
  return {
    saltId: createHash('sha256').update(salt).digest('hex').slice(0, 8),
    call: (name, input) => digest('call', canonicalJson({ name, input })).slice(0, 12),
    error: (text) => digest('error', normalizeErrorText(text)).slice(0, 12),
    label: (kind, value) => digest(`label:${kind}`, value).slice(0, 12),
    key: (value) => digest('key', value).slice(0, 32),
  };
}

const SALT_PATTERN = /^[0-9a-f]{64}$/;
const READ_RETRIES = 5;
const RETRY_DELAY_MS = 20;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (salt: Buffer): string => `${salt.toString('hex')}\n`;

/** Writes a complete salt to a new temp file next to `file` (mode 0600) and returns its path. */
async function writeTemp(file: string, salt: Buffer, logger: Logger): Promise<string> {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, hex(salt), { flag: 'wx', mode: 0o600 });
  await restrictMode(tmp, 0o600, logger);
  return tmp;
}

/**
 * Creates the salt file with its whole content in one step, so a concurrent start never reads it
 * half written: false when another process created it first.
 */
async function createSalt(file: string, salt: Buffer, logger: Logger): Promise<boolean> {
  const tmp = await writeTemp(file, salt, logger);
  try {
    await link(tmp, file);
    return true;
  } catch (error) {
    if (errnoCode(error) === 'EEXIST') return false;
    // A file system without hard links: create the file directly, as exclusively as it allows.
    try {
      await writeFile(file, hex(salt), { flag: 'wx', mode: 0o600 });
      await restrictMode(file, 0o600, logger);
      return true;
    } catch (fallback) {
      if (errnoCode(fallback) === 'EEXIST') return false;
      throw fallback;
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

async function readSalt(file: string): Promise<string> {
  let content = '';
  // A salt file written by an older version may be seen empty for a moment while it is created.
  for (let attempt = 0; attempt <= READ_RETRIES; attempt++) {
    content = (await readFile(file, 'utf8')).trim();
    if (content !== '' || attempt === READ_RETRIES) break;
    await sleep(RETRY_DELAY_MS);
  }
  return content;
}

/** The trimmed salt file content, or null when there is no salt file yet. */
async function readExistingSalt(file: string): Promise<string | null> {
  try {
    return await readSalt(file);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  }
}

export async function loadOrCreateSalt(configDir: string, logger: Logger): Promise<Buffer> {
  const file = join(configDir, 'salt');
  // A valid salt is used as it is, with no write and no mode change, so a config dir that is
  // read-only (a read-only mount, a sandbox) keeps working once it holds a salt.
  let content = await readExistingSalt(file);
  if (content === null) {
    await makePrivateDir(configDir, logger);
    const created = randomBytes(32);
    if (await createSalt(file, created, logger)) return created;
    // Another process created it first.
    content = await readSalt(file);
  }
  if (SALT_PATTERN.test(content)) return Buffer.from(content, 'hex');

  // Replaced by rename, so a reader sees the old or the new file, never a partial one. Two
  // processes replacing at once both read back what is on disk after their rename.
  const replacement = randomBytes(32);
  const tmp = await writeTemp(file, replacement, logger);
  try {
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
  logger.event('salt_replaced');
  const onDisk = (await readFile(file, 'utf8')).trim();
  return SALT_PATTERN.test(onDisk) ? Buffer.from(onDisk, 'hex') : replacement;
}
