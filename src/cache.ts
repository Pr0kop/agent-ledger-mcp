import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Fingerprinter } from './fingerprint.js';
import type { SummaryStore } from './ledger.js';
import type { Logger } from './log.js';
import type { FileSummary } from './types.js';

export const CACHE_FILE = 'summaries-v1.json';
const FORMAT = 1;

interface Entry {
  size: number;
  mtimeMs: number;
  summary: FileSummary;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SUMMARY_ARRAYS = ['responses', 'toolResults', 'humanTurns', 'turnDurationsMs', 'compactions'] as const;

function isSummary(value: unknown): value is FileSummary {
  return (
    isRecord(value) &&
    value.v === 1 &&
    SUMMARY_ARRAYS.every((key) => Array.isArray(value[key])) &&
    isRecord(value.stats)
  );
}

function isEntry(value: unknown): value is Entry {
  return (
    isRecord(value) &&
    typeof value.size === 'number' &&
    Number.isFinite(value.size) &&
    typeof value.mtimeMs === 'number' &&
    Number.isFinite(value.mtimeMs) &&
    isSummary(value.summary)
  );
}

async function readEntries(file: string, saltId: string, parser: string, logger: Logger): Promise<Map<string, Entry>> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return new Map(); // missing or unreadable: start empty
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!isRecord(parsed) || parsed.format !== FORMAT || parsed.salt_id !== saltId || parsed.parser !== parser || !isRecord(parsed.entries)) {
    logger.event('cache_reset');
    return new Map();
  }
  const entries = new Map<string, Entry>();
  for (const [key, entry] of Object.entries(parsed.entries)) {
    if (isEntry(entry)) entries.set(key, entry);
  }
  return entries;
}

export async function createDiskStore(o: {
  cacheDir: string;
  fp: Fingerprinter;
  parser: { name: string; version: number };
  logger: Logger;
}): Promise<SummaryStore> {
  const file = join(o.cacheDir, CACHE_FILE);
  const parser = `${o.parser.name}@${o.parser.version}`;
  let entries = await readEntries(file, o.fp.saltId, parser, o.logger);
  let touched = new Set<string>();
  let dirty = false;

  return {
    get(path, size, mtimeMs) {
      const key = o.fp.key(path);
      const hit = entries.get(key);
      if (hit === undefined || hit.size !== size || hit.mtimeMs !== mtimeMs) return undefined;
      touched.add(key);
      return hit.summary;
    },
    set(path, size, mtimeMs, summary) {
      const key = o.fp.key(path);
      entries.set(key, { size, mtimeMs, summary });
      touched.add(key);
      dirty = true;
    },
    async flush() {
      if (!dirty && touched.size === entries.size) return;
      const kept = new Map<string, Entry>();
      for (const key of touched) {
        const entry = entries.get(key);
        if (entry !== undefined) kept.set(key, entry);
      }
      const body = JSON.stringify({
        format: FORMAT,
        salt_id: o.fp.saltId,
        parser,
        entries: Object.fromEntries(kept),
      });
      const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await mkdir(o.cacheDir, { recursive: true, mode: 0o700 });
        await writeFile(tmp, body, { mode: 0o600 });
        await rename(tmp, file);
      } catch {
        await rm(tmp, { force: true }).catch(() => undefined);
        o.logger.event('cache_write_failed');
        return;
      }
      entries = kept;
      touched = new Set();
      dirty = false;
    },
  };
}
