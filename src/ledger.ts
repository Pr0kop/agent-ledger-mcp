import { discover, type DiscoveredFile, type Discovery, type SubagentMeta } from './discovery.js';
import type { Fingerprinter } from './fingerprint.js';
import type { Logger } from './log.js';
import type { TranscriptAdapter } from './parser/adapter.js';
import type { FileSummary, ResponseEvent } from './types.js';

export interface Transcript {
  kind: 'main' | 'subagent';
  agentId: string | null;
  agentType: string | null;
  metaModel: string | null;
  spawnDepth: number | null;
  summary: FileSummary;
  owned: ResponseEvent[];
  sharedDropped: number;
  mtimeMs: number;
  path: string; // memory only, never in outputs, cache or logs
}
export interface Session {
  id: string;
  projectDir: string; // directory name under projects/ (basename, not a path); memory only
  project: string | null;
  start: string | null;
  end: string | null;
  main: Transcript;
  subagents: Transcript[];
}
export interface LoadStats {
  projects: number;
  projectsDirMissing: boolean;
  mainFiles: number;
  subagentFiles: number;
  parsed: number;
  cacheHits: number;
  unreadable: number;
  metaMissing: number;
  duplicateSessionIds: number;
}
export interface Ledger {
  sessions: Session[];
  byId: Map<string, Session>;
  stats: LoadStats;
}
export interface SummaryStore {
  get(path: string, size: number, mtimeMs: number): FileSummary | undefined;
  set(path: string, size: number, mtimeMs: number, s: FileSummary): void;
  flush(): Promise<void>;
}
export interface LedgerOptions {
  claudeDir: string;
  fp: Fingerprinter;
  adapter: TranscriptAdapter;
  store: SummaryStore;
  logger: Logger;
}
export interface LedgerProvider {
  get(): Promise<Ledger>;
}

export function createMemoryStore(): SummaryStore {
  const entries = new Map<string, { size: number; mtimeMs: number; summary: FileSummary }>();
  return {
    get(path, size, mtimeMs) {
      const hit = entries.get(path);
      return hit !== undefined && hit.size === size && hit.mtimeMs === mtimeMs ? hit.summary : undefined;
    },
    set(path, size, mtimeMs, summary) {
      entries.set(path, { size, mtimeMs, summary });
    },
    flush: () => Promise.resolve(),
  };
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function epochOrLast(ts: string | null): number {
  if (ts === null) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

/** Ownership order: earliest first timestamp (null last), main before subagent, session id, agentId. */
function compareOwners(a: { sessionId: string; t: Transcript }, b: { sessionId: string; t: Transcript }): number {
  const ta = epochOrLast(a.t.summary.firstTs);
  const tb = epochOrLast(b.t.summary.firstTs);
  if (ta !== tb) return ta < tb ? -1 : 1;
  if (a.t.kind !== b.t.kind) return a.t.kind === 'main' ? -1 : 1;
  return byString(a.sessionId, b.sessionId) || byString(a.t.agentId ?? '', b.t.agentId ?? '');
}

function assignOwnership(sessions: Session[]): void {
  const all = sessions.flatMap((s) => [s.main, ...s.subagents].map((t) => ({ sessionId: s.id, t })));
  all.sort(compareOwners);
  const owned = new Set<string>();
  for (const { t } of all) {
    for (const response of t.summary.responses) {
      if (owned.has(response.msgId)) {
        t.sharedDropped++;
      } else {
        owned.add(response.msgId);
        t.owned.push(response);
      }
    }
  }
}

function latest(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

async function buildLedger(o: LedgerOptions, discovery: Discovery): Promise<Ledger> {
  const stats: LoadStats = {
    projects: discovery.projects,
    projectsDirMissing: discovery.projectsDirMissing,
    mainFiles: 0,
    subagentFiles: 0,
    parsed: 0,
    cacheHits: 0,
    unreadable: discovery.unreadable,
    metaMissing: 0,
    duplicateSessionIds: discovery.duplicateSessionIds,
  };
  // discover() has no logger: its failures (stat, list, unsafe file names) are logged here.
  for (let i = 0; i < discovery.unreadable; i++) o.logger.event('file_unreadable');
  if (discovery.duplicateSessionIds > 0) {
    o.logger.event('duplicate_session_id', { count: discovery.duplicateSessionIds });
  }

  const summarize = async (file: DiscoveredFile): Promise<FileSummary | null> => {
    try {
      const cached = o.store.get(file.path, file.size, file.mtimeMs);
      if (cached !== undefined) {
        stats.cacheHits++;
        return cached;
      }
      const summary = await o.adapter.parseFile(file.path, o.fp);
      o.store.set(file.path, file.size, file.mtimeMs, summary);
      stats.parsed++;
      return summary;
    } catch {
      // The error may carry the file path in its message: count it, never keep or log it.
      stats.unreadable++;
      o.logger.event('file_unreadable');
      return null;
    }
  };
  const transcript = (
    kind: Transcript['kind'],
    file: DiscoveredFile,
    summary: FileSummary,
    agentId: string | null,
    meta: SubagentMeta | null,
  ): Transcript => ({
    kind,
    agentId,
    agentType: meta?.agentType ?? null,
    metaModel: meta?.model ?? null,
    spawnDepth: meta?.spawnDepth ?? null,
    summary,
    owned: [],
    sharedDropped: 0,
    mtimeMs: file.mtimeMs,
    path: file.path,
  });

  const sessions: Session[] = [];
  for (const found of discovery.sessions) {
    stats.mainFiles++;
    stats.subagentFiles += found.subagents.length;
    const mainSummary = await summarize(found.main);
    if (mainSummary === null) continue;
    const main = transcript('main', found.main, mainSummary, null, null);
    const subagents: Transcript[] = [];
    for (const sub of found.subagents) {
      const summary = await summarize(sub);
      if (summary === null) continue;
      if (sub.meta === null) stats.metaMissing++;
      subagents.push(transcript('subagent', sub, summary, sub.agentId, sub.meta));
    }
    subagents.sort((a, b) => byString(a.agentId ?? '', b.agentId ?? ''));
    sessions.push({
      id: found.id,
      projectDir: found.projectDir,
      project: mainSummary.firstCwdBasename,
      start: mainSummary.firstTs,
      end: subagents.reduce((end, t) => latest(end, t.summary.lastTs), mainSummary.lastTs),
      main,
      subagents,
    });
  }
  sessions.sort((a, b) => byString(a.id, b.id));
  assignOwnership(sessions);

  await o.store.flush();
  o.logger.event('ledger_loaded', {
    sessions: sessions.length,
    projects: stats.projects,
    main_files: stats.mainFiles,
    subagent_files: stats.subagentFiles,
    parsed: stats.parsed,
    cache_hits: stats.cacheHits,
    unreadable: stats.unreadable,
    meta_missing: stats.metaMissing,
    duplicate_session_ids: stats.duplicateSessionIds,
  });
  return { sessions, byId: new Map(sessions.map((s) => [s.id, s])), stats };
}

export async function loadLedger(o: LedgerOptions): Promise<Ledger> {
  return buildLedger(o, await discover(o.claudeDir));
}

function signature(discovery: Discovery): string {
  const files = discovery.sessions.flatMap((s) => [s.main, ...s.subagents]);
  return files
    .map((f) => `${f.path}|${f.size}|${f.mtimeMs}`)
    .sort(byString)
    .join('\u0000');
}

export function createLedgerProvider(o: LedgerOptions): LedgerProvider {
  let previous: { signature: string; ledger: Ledger } | null = null;
  return {
    async get() {
      const discovery = await discover(o.claudeDir);
      const current = signature(discovery);
      if (previous !== null && previous.signature === current) return previous.ledger;
      const ledger = await buildLedger(o, discovery);
      // A file that failed to parse may succeed next time (EIO, EMFILE, a later chmod) without
      // changing the signature, so such a ledger is not reused. Discovery-level failures do not
      // count here: retrying cannot fix them.
      previous = ledger.stats.unreadable === discovery.unreadable ? { signature: current, ledger } : null;
      return ledger;
    },
  };
}

/** Main first, then subagents by agentId. */
export function transcriptsOf(s: Session, includeSubagents: boolean): Transcript[] {
  return includeSubagents ? [s.main, ...s.subagents] : [s.main];
}

/** Owned responses of the transcripts in `transcriptsOf` order, each in file order. */
export function allResponses(s: Session, includeSubagents: boolean): ResponseEvent[] {
  return transcriptsOf(s, includeSubagents).flatMap((t) => t.owned);
}
