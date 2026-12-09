import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFixture, type ResponseSpec, type Step } from '../eval/generator.js';
import { createFingerprinter } from '../src/fingerprint.js';
import {
  allResponses,
  createLedgerProvider,
  createMemoryStore,
  loadLedger,
  transcriptsOf,
  type Ledger,
} from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import type { TranscriptAdapter } from '../src/parser/adapter.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';

const fp = createFingerprinter(Buffer.alloc(32, 1));
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-ledger-'));
  roots.push(dir);
  return dir;
}

const SID_P = 'ffff0000-0000-4000-8000-000000000001';
const SID_Q = 'aaaa0000-0000-4000-8000-000000000002';
const resp = (extra: Partial<ResponseSpec> = {}): Step => ({ response: { model: 'claude-opus-5-5', ...extra } });

function load(claudeDir: string, adapter: TranscriptAdapter = claudeCodeAdapter) {
  const logger = createMemoryLogger();
  const ledger = loadLedger({ claudeDir, fp, adapter, store: createMemoryStore(), logger });
  return { ledger, logger };
}

function session(ledger: Ledger, id: string) {
  const found = ledger.byId.get(id);
  if (found === undefined) throw new Error(`missing session ${id}`);
  return found;
}

describe('ledger', () => {
  it('owns a shared response in the earliest file and counts it as shared elsewhere', async () => {
    // Q sorts first by id but starts a day later, so ownership must follow the first timestamp.
    const fixture = await writeFixture(tmp(), {
      seed: 31,
      sessions: [
        { id: SID_Q, project: 'proj', start: '2026-11-02T10:00:00.000Z', main: [resp({ id: 'msg_shared_0001' }), resp()] },
        { id: SID_P, project: 'proj', start: '2026-11-01T10:00:00.000Z', main: [resp({ id: 'msg_shared_0001' })] },
      ],
    });
    const { ledger } = load(fixture.claudeDir);
    const p = session(await ledger, SID_P);
    const q = session(await ledger, SID_Q);

    expect(p.main.owned.map((r) => r.msgId)).toEqual(['msg_shared_0001']);
    expect(p.main.sharedDropped).toBe(0);
    expect(q.main.summary.responses.map((r) => r.msgId)).toContain('msg_shared_0001');
    expect(q.main.owned.map((r) => r.msgId)).not.toContain('msg_shared_0001');
    expect(q.main.owned).toHaveLength(1);
    expect(q.main.sharedDropped).toBe(1);
  });

  it('computes project, start and end', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 32,
      sessions: [
        {
          id: SID_P,
          project: 'demo-proj',
          start: '2026-11-01T10:00:00.000Z',
          main: [{ human: 'string' }, resp()],
          subagents: [
            {
              id: 'late01',
              agentType: 'Explore',
              model: 'claude-sonnet-5-5',
              spawnDepth: 2,
              steps: [resp({ model: 'claude-sonnet-5-5' }), { wait: 600000 }, resp({ model: 'claude-sonnet-5-5' })],
            },
          ],
        },
      ],
    });
    const { ledger: pending, logger } = load(fixture.claudeDir);
    const ledger = await pending;
    const s = session(ledger, SID_P);

    expect(s.project).toBe('demo-proj');
    expect(s.projectDir).toBe(basename(dirname(fixture.sessions[0]!.mainPath)));
    expect(s.start).toBe('2026-11-01T10:00:00.000Z');
    expect(s.main.summary.lastTs).toBe('2026-11-01T10:00:01.000Z');
    expect(s.end).toBe('2026-11-01T10:10:03.000Z');

    expect(s.main).toMatchObject({ kind: 'main', agentId: null, agentType: null, metaModel: null, spawnDepth: null });
    expect(s.main.path).toBe(fixture.sessions[0]!.mainPath);
    expect(s.subagents).toHaveLength(1);
    expect(s.subagents[0]).toMatchObject({
      kind: 'subagent',
      agentId: 'agent-late01',
      agentType: 'Explore',
      metaModel: 'claude-sonnet-5-5',
      spawnDepth: 2,
      sharedDropped: 0,
    });
    expect(s.subagents[0]!.owned).toHaveLength(2);

    expect(ledger.sessions).toEqual([s]);
    expect(ledger.stats).toEqual({
      projects: 1,
      projectsDirMissing: false,
      mainFiles: 1,
      subagentFiles: 1,
      parsed: 2,
      cacheHits: 0,
      unreadable: 0,
      metaMissing: 0,
      duplicateSessionIds: 0,
    });
    const loaded = logger.lines.filter((l) => l.startsWith('agent-ledger ledger_loaded '));
    expect(loaded).toHaveLength(1);
    expect(JSON.parse(loaded[0]!.slice('agent-ledger ledger_loaded '.length))).toEqual({
      sessions: 1,
      projects: 1,
      main_files: 1,
      subagent_files: 1,
      parsed: 2,
      cache_hits: 0,
      unreadable: 0,
      meta_missing: 0,
      duplicate_session_ids: 0,
    });
  });

  it('skips a file that disappears before parsing and counts it as unreadable', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 33,
      sessions: [
        {
          id: SID_P,
          project: 'proj',
          main: [resp()],
          subagents: [{ id: 'gone01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] }],
        },
        { id: SID_Q, project: 'proj', main: [resp()] },
      ],
    });
    const pathCanary = fixture.canaries.find((c) => c.kind === 'path')!.value;
    const target = fixture.sessions[0]!.mainPath;
    const seen: string[] = [];
    const vanishing: TranscriptAdapter = {
      ...claudeCodeAdapter,
      parseFile: (path, f) => {
        seen.push(path);
        if (path === target) {
          return Promise.reject(
            Object.assign(new Error(`ENOENT: no such file, open '/home/${pathCanary}/x.jsonl'`), { code: 'ENOENT' }),
          );
        }
        return claudeCodeAdapter.parseFile(path, f);
      },
    };
    const { ledger: pending, logger } = load(fixture.claudeDir, vanishing);
    const ledger = await pending;

    expect(ledger.sessions.map((s) => s.id)).toEqual([SID_Q]);
    expect(ledger.byId.has(SID_P)).toBe(false);
    expect(seen.some((p) => p.includes('gone01'))).toBe(false);
    expect(ledger.stats.unreadable).toBe(1);
    expect(logger.lines).toContain('agent-ledger file_unreadable');
    for (const text of [...logger.lines, JSON.stringify(ledger.stats)]) {
      expect(text).not.toContain(pathCanary);
      expect(text).not.toContain('/home');
    }
  });

  it('provider reuses the ledger when nothing changed and reloads after a change', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 34,
      sessions: [
        {
          id: SID_P,
          project: 'proj',
          main: [resp()],
          subagents: [{ id: 'sub01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] }],
        },
        { id: SID_Q, project: 'proj', main: [resp()] },
      ],
    });
    let calls = 0;
    const counting: TranscriptAdapter = {
      ...claudeCodeAdapter,
      parseFile: (path, f) => {
        calls++;
        return claudeCodeAdapter.parseFile(path, f);
      },
    };
    const logger = createMemoryLogger();
    const provider = createLedgerProvider({
      claudeDir: fixture.claudeDir,
      fp,
      adapter: counting,
      store: createMemoryStore(),
      logger,
    });

    const first = await provider.get();
    expect(calls).toBe(3);
    const second = await provider.get();
    expect(second).toBe(first);
    expect(calls).toBe(3);

    const touched = new Date('2026-11-20T00:00:00.000Z');
    await utimes(fixture.sessions[1]!.mainPath, touched, touched);
    const third = await provider.get();
    expect(third).not.toBe(first);
    expect(calls).toBe(4);
    expect(third.stats).toMatchObject({ parsed: 1, cacheHits: 2 });
    expect(session(third, SID_Q).main.mtimeMs).toBe(touched.getTime());
    expect(logger.lines.filter((l) => l.startsWith('agent-ledger ledger_loaded'))).toHaveLength(2);
  });

  it('provider retries a file that failed to parse on the next call', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 36,
      sessions: [
        {
          id: SID_P,
          project: 'proj',
          main: [resp()],
          subagents: [{ id: 'sub01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] }],
        },
        { id: SID_Q, project: 'proj', main: [resp()] },
      ],
    });
    // Q's main file fails once (a transient EIO), then parses; no file changes on disk.
    // A file with an unsafe name is a discovery-level failure that retrying cannot fix.
    const flaky = fixture.sessions[1]!.mainPath;
    await writeFile(join(dirname(flaky), 'unsafe name.jsonl'), '{}\n');
    let failuresLeft = 1;
    let calls = 0;
    const adapter: TranscriptAdapter = {
      ...claudeCodeAdapter,
      parseFile: (path, f) => {
        calls++;
        if (path === flaky && failuresLeft > 0) {
          failuresLeft--;
          return Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
        }
        return claudeCodeAdapter.parseFile(path, f);
      },
    };
    const provider = createLedgerProvider({
      claudeDir: fixture.claudeDir,
      fp,
      adapter,
      store: createMemoryStore(),
      logger: createMemoryLogger(),
    });

    const first = await provider.get();
    expect(calls).toBe(3);
    expect(first.sessions.map((s) => s.id)).toEqual([SID_P]);
    expect(first.stats.unreadable).toBe(2);

    const second = await provider.get();
    expect(second).not.toBe(first);
    expect(calls).toBe(4); // only the failed file is parsed again; the good ones come from the store
    expect(second.stats).toMatchObject({ parsed: 1, cacheHits: 2, unreadable: 1 });
    expect(second.sessions.map((s) => s.id)).toEqual([SID_Q, SID_P]);

    const third = await provider.get();
    expect(third).toBe(second);
    expect(calls).toBe(4);
  });

  it('breaks ownership ties by main before subagent, then session id, then agent id, with no timestamp last', async () => {
    const sub = (id: string, msgIds: string[]) => ({
      id,
      agentType: 'Explore',
      model: 'claude-opus-5-5',
      steps: msgIds.map((m) => resp({ id: m })),
    });
    const fixture = await writeFixture(tmp(), {
      seed: 40,
      sessions: [
        {
          id: SID_P,
          project: 'proj',
          main: [resp({ id: 'msg_tie_main' })],
          subagents: [sub('a00', ['msg_tie_main', 'msg_tie_sub', 'msg_tie_session'])],
        },
        {
          id: SID_Q,
          project: 'proj',
          main: [resp({ id: 'msg_tie_main' })],
          subagents: [sub('b02', ['msg_tie_main', 'msg_tie_sub', 'msg_tie_session']), sub('a01', ['msg_tie_main', 'msg_tie_sub'])],
        },
      ],
    });
    // Every file gets the same first timestamp, except the ones listed in `none`.
    const owners = async (none: (path: string) => boolean): Promise<Map<string, string>> => {
      const adapter: TranscriptAdapter = {
        ...claudeCodeAdapter,
        parseFile: async (path, f) => ({
          ...(await claudeCodeAdapter.parseFile(path, f)),
          firstTs: none(path) ? null : '2026-11-01T10:00:00.000Z',
        }),
      };
      const ledger = await load(fixture.claudeDir, adapter).ledger;
      const out = new Map<string, string>();
      for (const sess of ledger.sessions) {
        for (const t of [sess.main, ...sess.subagents]) {
          for (const r of t.owned) out.set(r.msgId, `${sess.id === SID_P ? 'P' : 'Q'}:${t.agentId ?? 'main'}`);
        }
      }
      return out;
    };
    const tied = await owners(() => false);
    expect(tied.get('msg_tie_main')).toBe('Q:main'); // mains first, then the smaller session id (SID_Q)
    expect(tied.get('msg_tie_sub')).toBe('Q:agent-a01'); // subagents of one session: the smaller agent id
    expect(tied.get('msg_tie_session')).toBe('Q:agent-b02'); // session id before agent id: Q's b02 before P's a00

    const qMainPath = fixture.sessions[1]!.mainPath;
    const qMainUndated = await owners((path) => path === qMainPath);
    expect(qMainUndated.get('msg_tie_main')).toBe('P:main');
    const onlySubsDated = await owners((path) => !path.includes('subagents'));
    expect(onlySubsDated.get('msg_tie_main')).toBe('Q:agent-a01');
  });

  it('provider shares one load between parallel calls and loads again after it settles', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 37,
      sessions: [
        { id: SID_P, project: 'proj', main: [resp()] },
        { id: SID_Q, project: 'proj', main: [resp()] },
      ],
    });
    let calls = 0;
    const counting: TranscriptAdapter = {
      ...claudeCodeAdapter,
      parseFile: (path, f) => {
        calls++;
        return claudeCodeAdapter.parseFile(path, f);
      },
    };
    const logger = createMemoryLogger();
    const provider = createLedgerProvider({ claudeDir: fixture.claudeDir, fp, adapter: counting, store: createMemoryStore(), logger });
    const [a, b, c] = await Promise.all([provider.get(), provider.get(), provider.get()]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(calls).toBe(2);
    expect(logger.lines.filter((l) => l.startsWith('agent-ledger ledger_loaded'))).toHaveLength(1);

    // A call after the shared load settled checks the disk again.
    const touched = new Date('2026-11-21T00:00:00.000Z');
    await utimes(fixture.sessions[0]!.mainPath, touched, touched);
    const d = await provider.get();
    expect(d).not.toBe(a);
    expect(calls).toBe(3);
  });

  it('provider picks up a new transcript and drops a removed one', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 38,
      sessions: [
        { id: SID_P, project: 'proj', main: [resp()] },
        { id: SID_Q, project: 'proj', main: [resp()] },
      ],
    });
    const provider = createLedgerProvider({
      claudeDir: fixture.claudeDir,
      fp,
      adapter: claudeCodeAdapter,
      store: createMemoryStore(),
      logger: createMemoryLogger(),
    });
    const qPath = fixture.sessions[1]!.mainPath;
    const qText = await readFile(qPath, 'utf8');
    await rm(qPath);
    const first = await provider.get();
    expect(first.sessions.map((s) => s.id)).toEqual([SID_P]);

    await writeFile(qPath, qText);
    const added = await provider.get();
    expect(added).not.toBe(first);
    expect(added.sessions.map((s) => s.id).sort()).toEqual([SID_P, SID_Q].sort());
    expect(added.stats).toMatchObject({ parsed: 1, cacheHits: 1 });

    await rm(fixture.sessions[0]!.mainPath);
    const removed = await provider.get();
    expect(removed).not.toBe(added);
    expect(removed.sessions.map((s) => s.id)).toEqual([SID_Q]);
    expect(removed.stats).toMatchObject({ parsed: 0, cacheHits: 1 });
  });

  it('session end ignores a timestamp that does not parse', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 39,
      sessions: [
        {
          id: SID_P,
          project: 'proj',
          main: [resp()],
          subagents: [
            { id: 'sub01', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] },
            { id: 'sub02', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] },
          ],
        },
      ],
    });
    const lastTs = new Map<string, string | null>();
    const adapter: TranscriptAdapter = {
      ...claudeCodeAdapter,
      parseFile: async (path, f) => {
        const summary = await claudeCodeAdapter.parseFile(path, f);
        const name = path.endsWith('agent-sub01.jsonl') ? 'sub01' : path.endsWith('agent-sub02.jsonl') ? 'sub02' : 'main';
        const ts = { main: 'not a time', sub01: '2026-11-05T10:00:00.000Z', sub02: 'also not a time' }[name];
        lastTs.set(name, ts);
        return { ...summary, lastTs: ts };
      },
    };
    const { ledger } = load(fixture.claudeDir, adapter);
    const s = session(await ledger, SID_P);
    expect(lastTs.size).toBe(3);
    expect(s.end).toBe('2026-11-05T10:00:00.000Z');

    const onlyBad: TranscriptAdapter = {
      ...claudeCodeAdapter,
      parseFile: async (path, f) => ({ ...(await claudeCodeAdapter.parseFile(path, f)), lastTs: 'never' }),
    };
    expect(session(await load(fixture.claudeDir, onlyBad).ledger, SID_P).end).toBeNull();
  });

  it('allResponses orders main before subagents', async () => {
    const fixture = await writeFixture(tmp(), {
      seed: 35,
      sessions: [
        {
          id: SID_P,
          project: 'proj',
          main: [resp({ id: 'msg_main_0001' }), resp({ id: 'msg_main_0002' })],
          subagents: [
            { id: 'zz', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp({ id: 'msg_sub_z_0001' })] },
            { id: 'aa', agentType: 'Plan', model: 'claude-opus-5-5', steps: [resp({ id: 'msg_sub_a_0001' })] },
          ],
        },
      ],
    });
    const s = session(await load(fixture.claudeDir).ledger, SID_P);

    expect(transcriptsOf(s, true).map((t) => t.agentId)).toEqual([null, 'agent-aa', 'agent-zz']);
    expect(transcriptsOf(s, false).map((t) => t.agentId)).toEqual([null]);
    expect(allResponses(s, true).map((r) => r.msgId)).toEqual([
      'msg_main_0001',
      'msg_main_0002',
      'msg_sub_a_0001',
      'msg_sub_z_0001',
    ]);
    expect(allResponses(s, false).map((r) => r.msgId)).toEqual(['msg_main_0001', 'msg_main_0002']);
  });
});
