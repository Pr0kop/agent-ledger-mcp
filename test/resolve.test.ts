import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFixture, type SessionSpec } from '../eval/generator.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createMemoryStore, loadLedger, type Ledger } from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import { encodeProjectDir, MIN_PREFIX, resolveSession, STALE_ENV_WARNING, type Resolution } from '../src/resolve.js';

const fp = createFingerprinter(Buffer.alloc(32, 1));
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-resolve-'));
  roots.push(dir);
  return dir;
}

const ID_1 = 'abcdef01-1111-4111-8111-000000000001';
const ID_2 = 'abcdef02-1111-4111-8111-000000000002';
const ID_3 = '12345678-1111-4111-8111-000000000003';

interface Built {
  ledger: Ledger;
  cwds: Map<string, string>;
}
async function build(specs: Partial<SessionSpec>[]): Promise<Built> {
  const fixture = await writeFixture(tmp(), {
    seed: 41,
    sessions: specs.map((s) => ({ main: [{ human: 'string' as const }], ...s })),
  });
  const ledger = await loadLedger({
    claudeDir: fixture.claudeDir,
    fp,
    adapter: claudeCodeAdapter,
    store: createMemoryStore(),
    logger: createMemoryLogger(),
  });
  return { ledger, cwds: new Map(fixture.sessions.map((s) => [s.id, s.cwd])) };
}
const basic = (): Promise<Built> => build([{ id: ID_1 }, { id: ID_2 }, { id: ID_3 }]);
const noCtx = { sessionIdEnv: null, cwd: '/nowhere/at/all' };

function okId(r: Resolution): string {
  if (!r.ok) throw new Error(r.error);
  return r.session.id;
}

describe('resolveSession', () => {
  it('encodes the project dir like Claude Code', () => expect(encodeProjectDir('/home/u/my_proj.v2')).toBe('-home-u-my-proj-v2'));

  it('resolves an exact id and a unique 6 character prefix', async () => {
    const { ledger } = await basic();
    expect(MIN_PREFIX).toBe(6);
    const exact = resolveSession(ledger, ID_1, noCtx);
    expect(exact).toEqual({ ok: true, session: ledger.byId.get(ID_1), resolved: null, warnings: [] });
    expect(okId(resolveSession(ledger, '123456', noCtx))).toBe(ID_3);
    expect(okId(resolveSession(ledger, 'ABCDEF02', noCtx))).toBe(ID_2);
  });

  it('rejects a 5 character prefix with the exact sentence', async () => {
    const { ledger } = await basic();
    expect(resolveSession(ledger, 'abcde', noCtx)).toEqual({
      ok: false,
      error: 'Session id "abcde" is too short: use at least 6 characters of the id, or "current".',
    });
  });

  it('names the matches of an ambiguous prefix', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ id: `fedcba1${i}-1111-4111-8111-00000000001${i}` }));
    const { ledger } = await build([{ id: ID_1 }, { id: ID_2 }, ...many]);
    expect(resolveSession(ledger, 'abcdef', noCtx)).toEqual({
      ok: false,
      error: 'Session id "abcdef" matches 2 sessions (abcdef01, abcdef02): use a longer prefix.',
    });
    expect(resolveSession(ledger, 'FEDCBA', noCtx)).toEqual({
      ok: false,
      error: 'Session id "fedcba" matches 6 sessions (fedcba10, fedcba11, fedcba12, fedcba13, fedcba14): use a longer prefix.',
    });
  });

  it('reports an unknown id with the exact sentence', async () => {
    const { ledger } = await basic();
    expect(resolveSession(ledger, 'zzzzzz', noCtx)).toEqual({
      ok: false,
      error: 'No session matches "zzzzzz". Call list_sessions to find session ids.',
    });
    const noisy = `ZZZ\u0007ZZZ\n${'y'.repeat(100)}`;
    expect(resolveSession(ledger, noisy, noCtx)).toEqual({
      ok: false,
      error: `No session matches "zzzzzz${'y'.repeat(58)}". Call list_sessions to find session ids.`,
    });
  });

  it('resolves current from CLAUDE_CODE_SESSION_ID with method env', async () => {
    const { ledger } = await basic();
    const r = resolveSession(ledger, 'current', { sessionIdEnv: ID_2, cwd: '/nowhere/at/all' });
    // The three sessions share one project and ID_3 was written last.
    expect(r).toEqual({
      ok: true,
      session: ledger.byId.get(ID_2),
      resolved: { input: 'current', session_id: ID_2, method: 'env' },
      warnings: [STALE_ENV_WARNING],
    });
    expect(resolveSession(ledger, 'Current', { sessionIdEnv: ID_3, cwd: '/nowhere/at/all' })).toMatchObject({
      ok: true,
      resolved: { input: 'current', session_id: ID_3, method: 'env' },
    });
  });

  it('falls back to the newest main file of the cwd project', async () => {
    const { ledger, cwds } = await build([
      { id: ID_1, project: 'alpha', mtime: '2026-11-10T10:00:00.000Z' },
      { id: ID_2, project: 'alpha', mtime: '2026-11-10T12:00:00.000Z' },
      { id: ID_3, project: 'beta', mtime: '2026-11-10T13:00:00.000Z' },
    ]);
    const cwd = cwds.get(ID_1)!;
    expect(cwds.get(ID_2)).toBe(cwd);
    const r = resolveSession(ledger, 'current', { sessionIdEnv: 'deadbeef-0000-4000-8000-000000000000', cwd });
    expect(r).toEqual({
      ok: true,
      session: ledger.byId.get(ID_2),
      resolved: { input: 'current', session_id: ID_2, method: 'latest_in_project' },
      warnings: [],
    });
    expect(okId(resolveSession(ledger, 'current', { sessionIdEnv: null, cwd: cwds.get(ID_3)! }))).toBe(ID_3);
  });

  it('warns when the env session has a newer session in the same project', async () => {
    const { ledger } = await build([
      { id: ID_1, project: 'alpha', mtime: '2026-11-10T10:00:00.000Z' },
      { id: ID_2, project: 'alpha', mtime: '2026-11-10T12:00:00.000Z' },
      { id: ID_3, project: 'beta', mtime: '2026-11-10T13:00:00.000Z' },
    ]);
    const stale = resolveSession(ledger, 'current', { sessionIdEnv: ID_1, cwd: '/nowhere/at/all' });
    expect(stale).toMatchObject({ ok: true, resolved: { session_id: ID_1, method: 'env' }, warnings: [STALE_ENV_WARNING] });
    expect(STALE_ENV_WARNING).toBe(
      '"current" is the session the server started with, and another session in this project has later activity: pass an explicit session id if you mean a different one',
    );
    // The newest of its project, and a session alone in its project (a newer one elsewhere does not count).
    expect(resolveSession(ledger, 'current', { sessionIdEnv: ID_2, cwd: '/nowhere/at/all' })).toMatchObject({ warnings: [] });
    expect(resolveSession(ledger, 'current', { sessionIdEnv: ID_3, cwd: '/nowhere/at/all' })).toMatchObject({ warnings: [] });
  });

  it('resolves a whole id shorter than the prefix minimum and an id that differs from another only in case', async () => {
    const { ledger } = await build([{ id: 'abc' }, { id: 'AbCdEf-1' }, { id: 'abcdef-1' }, { id: 'xYz9' }]);
    expect(okId(resolveSession(ledger, 'abc', noCtx))).toBe('abc');
    expect(okId(resolveSession(ledger, 'AbCdEf-1', noCtx))).toBe('AbCdEf-1');
    expect(okId(resolveSession(ledger, 'abcdef-1', noCtx))).toBe('abcdef-1');
    expect(okId(resolveSession(ledger, 'XYZ9', noCtx))).toBe('xYz9');
    expect(resolveSession(ledger, 'ABCDEF-1', noCtx)).toEqual({
      ok: false,
      error: 'Session id "abcdef-1" matches 2 sessions that differ only in case (AbCdEf-1, abcdef-1): pass the id with its exact case.',
    });
    expect(resolveSession(ledger, 'ab', noCtx)).toMatchObject({ ok: false, error: expect.stringContaining('is too short') as unknown });
  });

  it('checks the prefix length after removing control characters', async () => {
    const { ledger } = await basic();
    expect(resolveSession(ledger, 'abc\u0000\u0001\u0002', noCtx)).toEqual({
      ok: false,
      error: 'Session id "abc" is too short: use at least 6 characters of the id, or "current".',
    });
  });

  it('breaks a modification time tie in the cwd project by the smaller session id', async () => {
    const same = '2026-11-10T12:00:00.000Z';
    const { ledger, cwds } = await build([
      { id: ID_2, project: 'alpha', mtime: same },
      { id: ID_1, project: 'alpha', mtime: same },
    ]);
    expect(okId(resolveSession(ledger, 'current', { sessionIdEnv: null, cwd: cwds.get(ID_1)! }))).toBe(ID_1);
  });

  it('explains when current cannot be resolved', async () => {
    const { ledger } = await basic();
    const error =
      'Could not resolve "current": no session matches CLAUDE_CODE_SESSION_ID and no sessions exist for this working directory. Pass a session id from list_sessions.';
    expect(resolveSession(ledger, 'current', noCtx)).toEqual({ ok: false, error });
    expect(
      resolveSession(ledger, 'current', { sessionIdEnv: 'deadbeef-0000-4000-8000-000000000000', cwd: '/nowhere/at/all' }),
    ).toEqual({ ok: false, error });
  });
});
