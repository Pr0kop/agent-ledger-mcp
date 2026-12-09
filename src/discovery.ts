import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errnoCode } from './log.js';
import { OTHER, SAFE_AGENT_TYPE, SAFE_ID, SAFE_MODEL } from './safe.js';
import { byString } from './order.js';

export interface SubagentMeta {
  agentType: string | null;
  model: string | null;
  spawnDepth: number | null;
}
export interface DiscoveredFile {
  path: string;
  size: number;
  mtimeMs: number;
}
export interface DiscoveredSubagent extends DiscoveredFile {
  agentId: string; // file stem 'agent-<id>'
  meta: SubagentMeta | null;
}
export interface DiscoveredSession {
  id: string;
  projectDir: string; // directory name under projects/, not a path
  main: DiscoveredFile;
  subagents: DiscoveredSubagent[];
}
export interface Discovery {
  sessions: DiscoveredSession[];
  projects: number;
  projectsDirMissing: boolean;
  unreadable: number;
  duplicateSessionIds: number;
}

const TRANSCRIPT_EXT = '.jsonl';
/** A meta file holds a few short fields; a larger one is not read. */
const META_MAX_BYTES = 64 * 1024;
const SUBAGENT_FILE = /^agent-.+\.jsonl$/;

type Entry = { kind: 'dir' | 'file'; size: number; mtimeMs: number } | { kind: 'other' } | { kind: 'absent' };

const isAbsent = (error: unknown): boolean => {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
};

class Walker {
  unreadable = 0;

  /**
   * lstat without following links. Every failure counts as unreadable, except a missing
   * path when `optional` (a session without a subagents directory is normal).
   */
  async entry(path: string, optional = false): Promise<Entry> {
    try {
      const st = await lstat(path);
      if (st.isDirectory()) return { kind: 'dir', size: st.size, mtimeMs: st.mtimeMs };
      if (st.isFile()) return { kind: 'file', size: st.size, mtimeMs: st.mtimeMs };
      return { kind: 'other' };
    } catch (error) {
      if (!(optional && isAbsent(error))) this.unreadable++;
      return { kind: 'absent' };
    }
  }

  /** Lists a directory that was just seen by `entry`; any failure counts as unreadable. */
  async names(dir: string): Promise<string[]> {
    try {
      return (await readdir(dir)).sort(byString);
    } catch {
      this.unreadable++;
      return [];
    }
  }

  /** A file stem becomes an id in results: one that is not a safe id is skipped and counted. */
  safeId(stem: string): boolean {
    if (SAFE_ID.test(stem)) return true;
    this.unreadable++;
    return false;
  }

  async file(path: string): Promise<DiscoveredFile | null> {
    const e = await this.entry(path);
    return e.kind === 'file' ? { path, size: e.size, mtimeMs: e.mtimeMs } : null;
  }

  async subagents(projectPath: string, sessionId: string): Promise<DiscoveredSubagent[]> {
    const sessionDir = join(projectPath, sessionId);
    if ((await this.entry(sessionDir, true)).kind !== 'dir') return [];
    const subDir = join(sessionDir, 'subagents');
    if ((await this.entry(subDir, true)).kind !== 'dir') return [];
    const found: DiscoveredSubagent[] = [];
    for (const name of await this.names(subDir)) {
      if (!SUBAGENT_FILE.test(name)) continue;
      const file = await this.file(join(subDir, name));
      if (file === null) continue;
      const agentId = name.slice(0, -TRANSCRIPT_EXT.length);
      if (!this.safeId(agentId)) continue;
      found.push({ ...file, agentId, meta: await this.meta(join(subDir, `${agentId}.meta.json`)) });
    }
    return found.sort((a, b) => byString(a.agentId, b.agentId));
  }

  /**
   * A subagent's meta, or null when it is missing, not a regular file, larger than
   * META_MAX_BYTES or not a JSON object. A failure other than a missing file counts as unreadable.
   */
  async meta(path: string): Promise<SubagentMeta | null> {
    let text: string;
    try {
      const st = await lstat(path);
      if (!st.isFile() || st.size > META_MAX_BYTES) return null;
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (!isAbsent(error)) this.unreadable++;
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const raw = parsed as Record<string, unknown>;
    return {
      agentType: kept(raw.agentType, SAFE_AGENT_TYPE),
      model: kept(raw.model, SAFE_MODEL),
      spawnDepth: isDepth(raw.spawnDepth) ? raw.spawnDepth : null,
    };
  }
}

/** A meta string: null when absent or not a string, OTHER when it fails its pattern. */
const kept = (value: unknown, pattern: RegExp): string | null =>
  typeof value !== 'string' ? null : pattern.test(value) ? value : OTHER;
const isDepth = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export async function discover(claudeDir: string): Promise<Discovery> {
  const walker = new Walker();
  const projectsPath = join(claudeDir, 'projects');
  let projectNames: string[];
  try {
    projectNames = (await readdir(projectsPath)).sort(byString);
  } catch (error) {
    const missing = isAbsent(error);
    return {
      sessions: [],
      projects: 0,
      projectsDirMissing: missing,
      unreadable: missing ? 0 : 1,
      duplicateSessionIds: 0,
    };
  }

  const sessions: DiscoveredSession[] = [];
  const seen = new Set<string>();
  let projects = 0;
  let duplicateSessionIds = 0;
  for (const projectDir of projectNames) {
    const projectPath = join(projectsPath, projectDir);
    if ((await walker.entry(projectPath)).kind !== 'dir') continue;
    projects++;
    for (const name of await walker.names(projectPath)) {
      if (!name.endsWith(TRANSCRIPT_EXT)) continue;
      const main = await walker.file(join(projectPath, name));
      if (main === null) continue;
      const id = name.slice(0, -TRANSCRIPT_EXT.length);
      if (!walker.safeId(id)) continue;
      if (seen.has(id)) {
        duplicateSessionIds++;
        continue;
      }
      seen.add(id);
      sessions.push({ id, projectDir, main, subagents: await walker.subagents(projectPath, id) });
    }
  }
  sessions.sort((a, b) => byString(a.id, b.id));
  return { sessions, projects, projectsDirMissing: false, unreadable: walker.unreadable, duplicateSessionIds };
}
