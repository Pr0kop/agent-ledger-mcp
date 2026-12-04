import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from './log.js';

export interface Fingerprinter {
  saltId: string; // first 8 hex of sha256(salt)
  call(name: string, input: unknown): string; // 12 hex
  error(text: string): string; // 12 hex over normalizeErrorText(text)
  label(kind: 'project' | 'branch', value: string): string; // 12 hex
  key(value: string): string; // 32 hex, cache keys
}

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

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

export async function loadOrCreateSalt(configDir: string, logger: Logger): Promise<Buffer> {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const file = join(configDir, 'salt');
  const fresh = (): Buffer => randomBytes(32);
  const hex = (salt: Buffer): string => `${salt.toString('hex')}\n`;

  const created = fresh();
  try {
    await writeFile(file, hex(created), { flag: 'wx', mode: 0o600 });
    return created;
  } catch (error) {
    if (!isErrno(error, 'EEXIST')) throw error;
  }

  let content = '';
  for (let attempt = 0; attempt <= READ_RETRIES; attempt++) {
    content = (await readFile(file, 'utf8')).trim();
    if (content !== '' || attempt === READ_RETRIES) break;
    await sleep(RETRY_DELAY_MS);
  }
  if (SALT_PATTERN.test(content)) return Buffer.from(content, 'hex');

  const replacement = fresh();
  await writeFile(file, hex(replacement), { mode: 0o600 });
  logger.event('salt_replaced');
  return replacement;
}
