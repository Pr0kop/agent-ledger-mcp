import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { copyFile, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFixture, type Step } from '../eval/generator.js';
import { discover } from '../src/discovery.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createMemoryStore, loadLedger } from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';

// Records every path handed to the fs calls that list, stat or open something,
// and fails the calls listed in `failures` (key '<call> <path>', value an errno code).
const fsSpy = vi.hoisted(() => {
  const paths: string[] = [];
  const failures = new Map<string, string>();
  const wrap = <F extends (...args: never[]) => unknown>(call: string, fn: F): F =>
    ((...args: Parameters<F>) => {
      const path = String((args as unknown[])[0]);
      paths.push(path);
      const code = failures.get(`${call} ${path}`);
      if (code !== undefined) return Promise.reject(Object.assign(new Error(`${code}: injected`), { code }));
      return fn(...args);
    }) as F;
  return { paths, failures, wrap };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: fsSpy.wrap('readdir', actual.readdir),
    opendir: fsSpy.wrap('opendir', actual.opendir),
    lstat: fsSpy.wrap('lstat', actual.lstat),
    stat: fsSpy.wrap('stat', actual.stat),
    readFile: fsSpy.wrap('readFile', actual.readFile),
    open: fsSpy.wrap('open', actual.open),
  };
});

const fp = createFingerprinter(Buffer.alloc(32, 1));
const roots: string[] = [];
afterEach(() => {
  fsSpy.failures.clear();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-discovery-'));
  roots.push(dir);
  return dir;
}

const SID_A = 'aaaa1111-1111-4111-8111-111111111111';
const SID_B = 'bbbb2222-2222-4222-8222-222222222222';
const resp = (model = 'claude-opus-5-5'): Step => ({ response: { model } });
const projectDirOf = (mainPath: string): string => dirname(mainPath);
const fileOf = (path: string): { path: string; size: number; mtimeMs: number } => {
  const st = statSync(path);
  return { path, size: st.size, mtimeMs: st.mtimeMs };
};

describe('discovery', () => {
  it('finds main and subagent transcripts with meta', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 21,
      sessions: [
        {
          id: SID_B,
          project: 'beta',
          main: [{ human: 'string' }, resp()],
          subagents: [
            { id: 'zz02', agentType: 'general-purpose', model: 'claude-opus-5-5', spawnDepth: 2, steps: [resp()] },
            { id: 'aa01', agentType: 'Explore', model: 'claude-sonnet-5-5', steps: [resp('claude-sonnet-5-5')] },
          ],
        },
        { id: SID_A, project: 'alpha', mtime: '2026-11-05T00:00:00.000Z', main: [resp()] },
      ],
    });
    const [b, a] = fixture.sessions;
    const d = await discover(fixture.claudeDir);

    expect(d).toMatchObject({ projects: 2, projectsDirMissing: false, unreadable: 0, duplicateSessionIds: 0 });
    expect(d.sessions.map((s) => s.id)).toEqual([SID_A, SID_B]);
    const [da, db] = d.sessions;
    expect(da!.projectDir).toBe(basename(projectDirOf(a!.mainPath)));
    expect(da!.main).toEqual(fileOf(a!.mainPath));
    expect(da!.main.mtimeMs).toBe(Date.parse('2026-11-05T00:00:00.000Z'));
    expect(da!.subagents).toEqual([]);

    const subDir = join(projectDirOf(b!.mainPath), SID_B, 'subagents');
    expect(db!.projectDir).toBe(basename(projectDirOf(b!.mainPath)));
    expect(db!.main).toEqual(fileOf(b!.mainPath));
    expect(db!.subagents).toEqual([
      {
        ...fileOf(join(subDir, 'agent-aa01.jsonl')),
        agentId: 'agent-aa01',
        meta: { agentType: 'Explore', model: 'claude-sonnet-5-5', spawnDepth: 1 },
      },
      {
        ...fileOf(join(subDir, 'agent-zz02.jsonl')),
        agentId: 'agent-zz02',
        meta: { agentType: 'general-purpose', model: 'claude-opus-5-5', spawnDepth: 2 },
      },
    ]);
  });

  it('reports projectsDirMissing for a claude dir without projects', async () => {
    const empty = tmp();
    const missing = { sessions: [], projects: 0, projectsDirMissing: true, unreadable: 0, duplicateSessionIds: 0 };
    expect(await discover(empty)).toEqual(missing);
    expect(await discover(join(empty, 'absent'))).toEqual(missing);
    await writeFile(join(empty, 'projects'), 'not a directory');
    expect(await discover(empty)).toEqual(missing);
  });

  it('skips symlinked project dirs and files', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 22,
      sessions: [
        {
          id: SID_A,
          project: 'alpha',
          main: [resp()],
          subagents: [{ id: 'aa01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] }],
        },
        { id: SID_B, project: 'alpha', main: [resp()], toolResultsFile: false },
      ],
    });
    const projectDir = projectDirOf(fixture.sessions[0]!.mainPath);
    const subDir = join(projectDir, SID_A, 'subagents');
    await symlink(projectDir, join(fixture.claudeDir, 'projects', 'linked-project'));
    await symlink(fixture.sessions[0]!.mainPath, join(projectDir, 'linked-session.jsonl'));
    await symlink(join(subDir, 'agent-aa01.jsonl'), join(subDir, 'agent-linked.jsonl'));
    await symlink(join(projectDir, SID_A), join(projectDir, SID_B));

    const d = await discover(fixture.claudeDir);
    expect(d).toMatchObject({ projects: 1, unreadable: 0, duplicateSessionIds: 0 });
    expect(d.sessions.map((s) => s.id)).toEqual([SID_A, SID_B]);
    expect(d.sessions[0]!.subagents.map((s) => s.agentId)).toEqual(['agent-aa01']);
    expect(d.sessions[1]!.subagents).toEqual([]);
  });

  it('never lists files under tool-results', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 23,
      sessions: [
        {
          id: SID_A,
          project: 'alpha',
          main: [resp()],
          subagents: [{ id: 'aa01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] }],
        },
      ],
    });
    const toolResults = join(projectDirOf(fixture.sessions[0]!.mainPath), SID_A, 'tool-results');
    await mkdir(toolResults, { recursive: true });
    await writeFile(join(toolResults, 'x.jsonl'), '{}\n');
    await writeFile(join(toolResults, 'agent-zz.jsonl'), '{}\n');
    await writeFile(join(toolResults, 'agent-zz.meta.json'), '{"agentType":"Explore"}');

    fsSpy.paths.length = 0;
    const d = await discover(fixture.claudeDir);
    expect(d.sessions.map((s) => s.id)).toEqual([SID_A]);
    expect(d.sessions[0]!.subagents.map((s) => s.agentId)).toEqual(['agent-aa01']);
    expect(fsSpy.paths.length).toBeGreaterThan(0);
    expect(fsSpy.paths.filter((p) => p.includes('tool-results'))).toEqual([]);
  });

  it('counts a transcript or dir that fails to stat or list as unreadable', async () => {
    const SID_C = 'cccc3333-3333-4333-8333-333333333333';
    const fixture = await writeFixture(tmp(), {
      seed: 26,
      sessions: [
        {
          id: SID_A,
          project: 'alpha',
          main: [resp()],
          subagents: [
            { id: 'aa01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] },
            { id: 'bb02', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] },
          ],
        },
        { id: SID_C, project: 'alpha', main: [resp()] },
        { id: SID_B, project: 'beta', main: [resp()] },
      ],
    });
    const [a, c, b] = fixture.sessions;
    const subDir = join(projectDirOf(a!.mainPath), SID_A, 'subagents');
    // A file listed by readdir that is gone before lstat, a subagent and a project dir that fail.
    fsSpy.failures.set(`lstat ${c!.mainPath}`, 'ENOENT');
    fsSpy.failures.set(`lstat ${join(subDir, 'agent-bb02.jsonl')}`, 'EACCES');
    fsSpy.failures.set(`readdir ${projectDirOf(b!.mainPath)}`, 'EACCES');

    const d = await discover(fixture.claudeDir);
    expect(d).toMatchObject({ projects: 2, projectsDirMissing: false, unreadable: 3, duplicateSessionIds: 0 });
    expect(d.sessions.map((s) => s.id)).toEqual([SID_A]);
    expect(d.sessions[0]!.subagents.map((s) => s.agentId)).toEqual(['agent-aa01']);

    fsSpy.failures.clear();
    fsSpy.failures.set(`readdir ${join(fixture.claudeDir, 'projects')}`, 'EACCES');
    expect(await discover(fixture.claudeDir)).toEqual({
      sessions: [],
      projects: 0,
      projectsDirMissing: false,
      unreadable: 1,
      duplicateSessionIds: 0,
    });
  });

  it('keeps one session per id across project dirs and counts the duplicate', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 24,
      sessions: [
        { id: SID_A, project: 'beta', main: [resp()] },
        { id: SID_A, project: 'alpha', main: [resp()] },
      ],
    });
    const alphaDir = basename(projectDirOf(fixture.sessions[1]!.mainPath));
    const d = await discover(fixture.claudeDir);
    expect(d).toMatchObject({ projects: 2, unreadable: 0, duplicateSessionIds: 1 });
    expect(d.sessions).toHaveLength(1);
    expect(d.sessions[0]!.projectDir).toBe(alphaDir);
    expect(d.sessions[0]!.main.path).toBe(fixture.sessions[1]!.mainPath);

    const logger = createMemoryLogger();
    const ledger = await loadLedger({
      claudeDir: fixture.claudeDir,
      fp,
      adapter: claudeCodeAdapter,
      store: createMemoryStore(),
      logger,
    });
    expect(ledger.stats.duplicateSessionIds).toBe(1);
    expect(ledger.sessions.map((s) => s.projectDir)).toEqual([alphaDir]);
    expect(logger.lines).toContain('agent-ledger duplicate_session_id {"count":1}');
  });

  it('keeps a subagent with missing or malformed meta', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 25,
      sessions: [
        {
          id: SID_A,
          project: 'alpha',
          main: [resp()],
          subagents: [
            { id: 'aa01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] },
            { id: 'bb02', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] },
            { id: 'cc03', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] },
          ],
        },
      ],
    });
    const subDir = join(projectDirOf(fixture.sessions[0]!.mainPath), SID_A, 'subagents');
    await rm(join(subDir, 'agent-aa01.meta.json'));
    await writeFile(join(subDir, 'agent-bb02.meta.json'), '{"agentType": "Explore", ');
    await writeFile(
      join(subDir, 'agent-cc03.meta.json'),
      JSON.stringify({ agentType: 7, model: 'claude-haiku-5-5', spawnDepth: 1.5, description: 'Task text' }),
    );

    const d = await discover(fixture.claudeDir);
    expect(d.unreadable).toBe(0);
    expect(d.sessions[0]!.subagents.map((s) => [s.agentId, s.meta])).toEqual([
      ['agent-aa01', null],
      ['agent-bb02', null],
      ['agent-cc03', { agentType: null, model: 'claude-haiku-5-5', spawnDepth: null }],
    ]);

    const ledger = await loadLedger({
      claudeDir: fixture.claudeDir,
      fp,
      adapter: claudeCodeAdapter,
      store: createMemoryStore(),
      logger: createMemoryLogger(),
    });
    const subs = ledger.sessions[0]!.subagents;
    expect(subs.map((t) => [t.agentId, t.agentType, t.metaModel, t.spawnDepth])).toEqual([
      ['agent-aa01', null, null, null],
      ['agent-bb02', null, null, null],
      ['agent-cc03', null, 'claude-haiku-5-5', null],
    ]);
    expect(subs.every((t) => t.owned.length === 1)).toBe(true);
    expect(ledger.stats.metaMissing).toBe(2);
    expect(ledger.stats.subagentFiles).toBe(3);
  });

  it('skips a meta file over 64 KiB, counts a meta that fails to read as unreadable and keeps only a whole non-negative spawnDepth', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 26,
      sessions: [
        {
          id: SID_A,
          project: 'alpha',
          main: [resp()],
          subagents: ['aa01', 'bb02', 'cc03', 'dd04', 'ee05'].map((id) => ({ id, agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] })),
        },
      ],
    });
    const subDir = join(projectDirOf(fixture.sessions[0]!.mainPath), SID_A, 'subagents');
    const big = JSON.stringify({ agentType: 'Explore', model: 'claude-opus-5-5', spawnDepth: 1, pad: 'x'.repeat(64 * 1024) });
    await writeFile(join(subDir, 'agent-aa01.meta.json'), big);
    fsSpy.failures.set(`readFile ${join(subDir, 'agent-bb02.meta.json')}`, 'EACCES');
    fsSpy.failures.set(`lstat ${join(subDir, 'agent-cc03.meta.json')}`, 'EIO');
    await writeFile(join(subDir, 'agent-dd04.meta.json'), JSON.stringify({ agentType: 'Explore', spawnDepth: -1 }));
    await writeFile(join(subDir, 'agent-ee05.meta.json'), JSON.stringify({ agentType: 'Explore', spawnDepth: 2 ** 60 }));

    fsSpy.paths.length = 0;
    const d = await discover(fixture.claudeDir);
    expect(d.unreadable).toBe(2);
    expect(d.sessions[0]!.subagents.map((s) => [s.agentId, s.meta])).toEqual([
      ['agent-aa01', null],
      ['agent-bb02', null],
      ['agent-cc03', null],
      ['agent-dd04', { agentType: 'Explore', model: null, spawnDepth: null }],
      ['agent-ee05', { agentType: 'Explore', model: null, spawnDepth: null }],
    ]);
    // The large meta is never opened.
    expect(fsSpy.paths.filter((p) => p.endsWith('agent-aa01.meta.json'))).toEqual([join(subDir, 'agent-aa01.meta.json')]);
    // A missing meta is not a failure.
    await rm(join(subDir, 'agent-dd04.meta.json'));
    expect((await discover(fixture.claudeDir)).unreadable).toBe(2);
  });

  it('skips and counts a main transcript whose file name is not a safe id', async () => {
    const fixture = await writeFixture(tmp(), { seed: 27, sessions: [{ id: SID_A, project: 'alpha', main: [resp()] }] });
    const mainPath = fixture.sessions[0]!.mainPath;
    const projectDir = projectDirOf(mainPath);
    const unsafe = 'cnry unsafe stem';
    await copyFile(mainPath, join(projectDir, `${unsafe}.jsonl`));
    await mkdir(join(projectDir, unsafe, 'subagents'), { recursive: true });
    await copyFile(mainPath, join(projectDir, unsafe, 'subagents', 'agent-x1.jsonl'));

    fsSpy.paths.length = 0;
    const d = await discover(fixture.claudeDir);
    expect(d).toMatchObject({ projects: 1, unreadable: 1, duplicateSessionIds: 0 });
    expect(d.sessions.map((s) => s.id)).toEqual([SID_A]);
    expect(fsSpy.paths.filter((p) => p.startsWith(`${join(projectDir, unsafe)}${sep}`))).toEqual([]);

    const logger = createMemoryLogger();
    const ledger = await loadLedger({ claudeDir: fixture.claudeDir, fp, adapter: claudeCodeAdapter, store: createMemoryStore(), logger });
    expect(ledger.sessions.map((s) => s.id)).toEqual([SID_A]);
    expect(ledger.stats).toMatchObject({ mainFiles: 1, unreadable: 1 });
    expect(logger.lines.filter((l) => l === 'agent-ledger file_unreadable')).toHaveLength(1);
    expect(logger.lines.join('\n')).not.toContain('cnry');
  });

  it('skips and counts a subagent whose file name is not a safe id', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 28,
      sessions: [
        {
          id: SID_A,
          project: 'alpha',
          main: [resp()],
          subagents: [{ id: 'aa01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] }],
        },
      ],
    });
    const subDir = join(projectDirOf(fixture.sessions[0]!.mainPath), SID_A, 'subagents');
    await copyFile(join(subDir, 'agent-aa01.jsonl'), join(subDir, 'agent-cnry bad.jsonl'));
    await copyFile(join(subDir, 'agent-aa01.meta.json'), join(subDir, 'agent-cnry bad.meta.json'));

    fsSpy.paths.length = 0;
    const d = await discover(fixture.claudeDir);
    expect(d.unreadable).toBe(1);
    expect(d.sessions[0]!.subagents.map((s) => s.agentId)).toEqual(['agent-aa01']);
    expect(fsSpy.paths.filter((p) => p.endsWith('agent-cnry bad.meta.json'))).toEqual([]);

    const logger = createMemoryLogger();
    const ledger = await loadLedger({ claudeDir: fixture.claudeDir, fp, adapter: claudeCodeAdapter, store: createMemoryStore(), logger });
    expect(ledger.sessions[0]!.subagents.map((t) => t.agentId)).toEqual(['agent-aa01']);
    expect(ledger.stats).toMatchObject({ subagentFiles: 1, unreadable: 1 });
    expect(logger.lines.filter((l) => l === 'agent-ledger file_unreadable')).toHaveLength(1);
    expect(logger.lines.join('\n')).not.toContain('cnry');
  });

  it('replaces an unsafe meta agentType with (other)', async () => {
    const sub = (id: string, agentType: string) => ({ id, agentType, model: 'claude-opus-5-5', steps: [resp()] });
    const fixture = await writeFixture(tmp(), {
      seed: 29,
      sessions: [
        {
          id: SID_A,
          project: 'alpha',
          main: [resp()],
          subagents: [
            sub('aa01', 'plugin:code-reviewer.v2'),
            sub('bb02', 'Explore\ncnry task text'),
            sub('cc03', 'x'.repeat(65)),
            sub('dd04', 'y'.repeat(64)),
          ],
        },
      ],
    });
    const d = await discover(fixture.claudeDir);
    expect(d.sessions[0]!.subagents.map((s) => s.meta?.agentType)).toEqual([
      'plugin:code-reviewer.v2',
      '(other)',
      '(other)',
      'y'.repeat(64),
    ]);

    const ledger = await loadLedger({
      claudeDir: fixture.claudeDir,
      fp,
      adapter: claudeCodeAdapter,
      store: createMemoryStore(),
      logger: createMemoryLogger(),
    });
    expect(ledger.sessions[0]!.subagents.map((t) => t.agentType)).toEqual([
      'plugin:code-reviewer.v2',
      '(other)',
      '(other)',
      'y'.repeat(64),
    ]);
    expect(ledger.stats.metaMissing).toBe(0);
  });

  it('replaces an unsafe meta model with (other)', async () => {
    const sub = (id: string, model: string) => ({ id, agentType: 'Explore', model, steps: [resp()] });
    const fixture = await writeFixture(tmp(), {
      seed: 30,
      sessions: [
        {
          id: SID_A,
          project: 'alpha',
          main: [resp()],
          subagents: [
            sub('aa01', 'claude-sonnet-5-5 (fast)'),
            sub('bb02', 'vendor/claude-opus-5-5'),
            sub('cc03', 'm'.repeat(61)),
            sub('dd04', 'claude-opus-5-5\u0000cnry'),
          ],
        },
      ],
    });
    const d = await discover(fixture.claudeDir);
    expect(d.sessions[0]!.subagents.map((s) => s.meta?.model)).toEqual([
      'claude-sonnet-5-5 (fast)',
      '(other)',
      '(other)',
      '(other)',
    ]);

    const ledger = await loadLedger({
      claudeDir: fixture.claudeDir,
      fp,
      adapter: claudeCodeAdapter,
      store: createMemoryStore(),
      logger: createMemoryLogger(),
    });
    expect(ledger.sessions[0]!.subagents.map((t) => t.metaModel)).toEqual([
      'claude-sonnet-5-5 (fast)',
      '(other)',
      '(other)',
      '(other)',
    ]);
  });
});
