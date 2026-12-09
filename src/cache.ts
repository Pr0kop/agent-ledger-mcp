import { randomBytes } from 'node:crypto';
import { lstat, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Fingerprinter } from './fingerprint.js';
import { makePrivateDir } from './fs-mode.js';
import type { SummaryStore } from './ledger.js';
import { errnoCode, type Logger } from './log.js';
import { USAGE_GAPS, type FileSummary } from './types.js';

export const CACHE_FILE = 'summaries-v1.json';
const FORMAT = 1;
/** Temp files of a write that was killed before its rename; removed when older than this. */
const STALE_TEMP_MS = 10 * 60 * 1000;
const TEMP_FILE = new RegExp(`^${CACHE_FILE.replace(/\./g, '\\.')}\\.\\d+\\.[0-9a-f]+\\.tmp$`);

interface Entry {
  size: number;
  mtimeMs: number;
  summary: FileSummary;
}

const count = z.int().min(0);
const counts = z.record(z.string(), count);
const nullableString = z.string().nullable();
const TokensSchema = z.object({
  input: count,
  output: count,
  cache_read: count,
  cache_write_5m: count,
  cache_write_1h: count,
});
const ModelUsageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadInputTokens: z.number(),
  cacheCreationInputTokens: z.number(),
  cacheCreationEphemeral5mInputTokens: z.number().nullable(),
  cacheCreationEphemeral1hInputTokens: z.number().nullable(),
  webSearchRequests: z.number(),
  costUSD: z.number(),
});

/**
 * Every field the ledger and the reports read, down to array elements: an entry that passes is
 * safe to build results from, so a damaged or outdated entry is dropped and its file parsed again.
 */
const SummarySchema = z.object({
  v: z.literal(1),
  firstTs: nullableString,
  lastTs: nullableString,
  firstCwdBasename: nullableString,
  firstGitBranch: nullableString,
  version: nullableString,
  responses: z.array(
    z.object({
      msgId: z.string(),
      model: z.string(),
      ts: nullableString,
      usage: TokensSchema.nullable(),
      speed: z.string(),
      webSearchRequests: count,
      gitBranch: nullableString,
      isSidechain: z.boolean(),
      toolCalls: z.array(z.object({ toolUseId: z.string(), name: z.string(), fingerprint: z.string() })),
      usageGaps: z.array(z.enum(USAGE_GAPS)),
    }),
  ),
  toolResults: z.array(z.object({ toolUseId: z.string(), isError: z.boolean(), errorFingerprint: nullableString })),
  humanTurns: z.array(z.string()),
  turnDurationsMs: z.array(count),
  compactions: z.array(z.string()),
  costState: z.object({ totalCostUSD: z.number(), modelUsage: z.record(z.string(), ModelUsageSchema) }).nullable(),
  stats: z.object({
    lines: count,
    malformed: count,
    truncatedLast: z.boolean(),
    syntheticLines: count,
    recordTypes: counts,
    missingFields: counts,
    unknownUsageKeys: counts,
    usageMismatch: count,
    iterationTypes: counts,
  }),
}) satisfies z.ZodType<FileSummary>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEntry(value: unknown): value is Entry {
  return (
    isRecord(value) &&
    typeof value.size === 'number' &&
    Number.isFinite(value.size) &&
    typeof value.mtimeMs === 'number' &&
    Number.isFinite(value.mtimeMs) &&
    SummarySchema.safeParse(value.summary).success
  );
}

async function readEntries(file: string, saltId: string, parser: string, logger: Logger): Promise<Map<string, Entry>> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    // Missing is the normal first start; any other failure starts empty too, but is logged.
    const code = errnoCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') logger.event('cache_reset');
    return new Map();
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

/** Removes temp files left by a write that was killed between its two steps. */
async function removeStaleTemps(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return; // no cache dir yet, or unreadable: the next flush reports a real problem
  }
  const now = Date.now();
  for (const name of names) {
    if (!TEMP_FILE.test(name)) continue;
    const path = join(dir, name);
    try {
      const st = await lstat(path);
      if (st.isFile() && now - st.mtimeMs > STALE_TEMP_MS) await rm(path, { force: true });
    } catch {
      // Gone already or not removable: it is retried at the next start.
    }
  }
}

export async function createDiskStore(o: {
  cacheDir: string;
  fp: Fingerprinter;
  parser: { name: string; version: number };
  logger: Logger;
}): Promise<SummaryStore> {
  const file = join(o.cacheDir, CACHE_FILE);
  const parser = `${o.parser.name}@${o.parser.version}`;
  await removeStaleTemps(o.cacheDir);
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
    clear() {
      entries = new Map();
      touched = new Set();
      dirty = true;
    },
    async flush(options) {
      // Keys carry no Claude dir, so an entry nobody touched may belong to another Claude dir that
      // shares this cache: entries are dropped only when this load touched some (and the caller
      // allows it), never after a load that found no transcripts.
      const prune = (options?.prune ?? true) && touched.size > 0;
      if (!dirty && (!prune || touched.size === entries.size)) return;
      let kept = entries;
      if (prune) {
        kept = new Map();
        for (const key of touched) {
          const entry = entries.get(key);
          if (entry !== undefined) kept.set(key, entry);
        }
      }
      const body = JSON.stringify({
        format: FORMAT,
        salt_id: o.fp.saltId,
        parser,
        entries: Object.fromEntries(kept),
      });
      const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await makePrivateDir(o.cacheDir, o.logger);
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
