import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runCli, type CliIo } from '../src/doctor.js';
import { isFsError } from '../src/log.js';
import type { ListSessionsResult } from '../src/report/list-sessions.js';
import { TOOL_NAMES } from '../src/tools/register.js';
import { E_CURSOR } from '../src/tools/result.js';
import type { LabelMode } from '../src/types.js';
import type { Canary, CanaryKind, FixtureSpec, ResponseSpec, Step, ToolSpec } from './generator.js';
import { startHarness, type Harness } from './harness.js';

const MODES: LabelMode[] = ['basic', 'none', 'full'];
const never: CanaryKind[] = ['prompt', 'input', 'output', 'error', 'path', 'text', 'thinking', 'desc'];
const IDS = ['pv0001', 'pv0002', 'pv0003'] as const;
/** A working directory the first session moves to: no part of it may reach any output. */
const MOVED_CWD = '/srv/moved-workdir/inner';

const opus = (tools: ToolSpec[] = [], extra: Partial<ResponseSpec> = {}): Step => ({
  response: { model: 'claude-opus-5-5', usage: { input: 100, output: 50 }, tools, ...extra },
});
const sonnet = (tools: ToolSpec[]): Step => ({
  response: { model: 'claude-sonnet-5-5', usage: { input: 200, output: 40, cache_write_5m: 300 }, tools, thinking: true },
});

/**
 * Three sessions with titles, subagents and their meta, a compaction, cost-state, every loop rule,
 * malformed and truncated lines, unknown records, branch and cwd changes and tool-results files.
 * Sessions without a project get the project canary, and every session's default branch is a canary.
 */
const fixture: FixtureSpec = {
  seed: 1399,
  sessions: [
    {
      id: IDS[0],
      title: true,
      costState: {
        totalCostUSD: 0.05,
        modelUsage: { 'claude-opus-5-5': { inputTokens: 3000, outputTokens: 1000, costUSD: 0.032 } },
      },
      main: [
        { human: 'string' },
        opus([{ name: 'Read', input: 'a' }], {
          thinking: true,
          text: true,
          usage: { input: 100, output: 50, cache_read: 4000, cache_write_5m: 500, cache_write_1h: 200 },
        }),
        // R1: with the call above, four identical Read calls
        opus([{ name: 'Read', input: 'a' }]),
        opus([{ name: 'Read', input: 'a' }]),
        opus([{ name: 'Read', input: 'a' }]),
        { turnDuration: 40000 },
        { human: 'list' },
        { meta: true },
        { compact: true },
        // R3: four failing Bash calls with distinct inputs and errors
        opus([
          { name: 'Bash', input: 'b1', error: 'e1' },
          { name: 'Bash', input: 'b2', error: 'e2' },
        ]),
        opus([{ name: 'Bash', input: 'b3', error: 'e3' }]),
        opus([{ name: 'Bash', input: 'b4', error: 'e4' }]),
        // R2: one error repeated with other calls between
        opus([{ name: 'Grep', input: 'g1', error: 'E' }]),
        opus([{ name: 'Edit', input: 'd1' }]),
        opus([{ name: 'Grep', input: 'g2', error: 'E' }]),
        opus([{ name: 'Edit', input: 'd2' }]),
        opus([{ name: 'Grep', input: 'g3', error: 'E' }]),
        { malformed: true },
        { unknown: 'attachment' },
        { unknown: 'brand-new-type' },
        opus([{ name: 'Glob', input: 'p' }], { branch: 'side-branch' }),
        opus([{ name: 'Write', input: 'w' }], { cwd: MOVED_CWD }),
        { response: { model: 'claude-mystery-9', usage: { input: 10, output: 10 } } },
        { response: { model: '<synthetic>', usage: { input: 0, output: 0 } } },
        { turnDuration: 30000 },
        { truncated: true },
      ],
      subagents: [
        {
          id: 'explore01',
          agentType: 'Explore',
          model: 'claude-sonnet-5-5',
          steps: [sonnet([{ name: 'Grep', input: 'q' }, { name: 'Grep', input: 'q' }]), sonnet([{ name: 'Grep', input: 'q' }])],
        },
        {
          id: 'gp02',
          agentType: 'general-purpose',
          model: 'claude-opus-5-5',
          spawnDepth: 2,
          steps: [{ malformed: true }, opus([{ name: 'Read', input: 'a', error: 'nf' }]), { unknown: 'brand-new-type' }],
        },
      ],
    },
    {
      id: IDS[1],
      project: 'beta-proj',
      title: true,
      costState: { totalCostUSD: 0.001 },
      main: [
        { human: 'string' },
        opus([{ name: 'Read', input: 'r' }]),
        { response: { model: 'claude-opus-5-5', usage: null, tools: [{ name: 'Bash', input: 'n', error: 'x' }] } },
        opus([], { speed: 'fast', usage: { input: 100, output: 50, web_search: 2 } }),
        { response: { model: 'claude-haiku-5-5', usage: { input: 100, output: 10 } } },
        { wait: 600000 },
        opus([], { text: true }),
      ],
    },
    {
      id: IDS[2],
      title: true,
      main: [{ human: 'string' }, opus([{ name: 'Read', input: 'z' }], { thinking: true }), { turnDuration: 5000 }],
    },
  ],
};

interface CallOutput {
  channel: string;
  tool: string;
  expectError: boolean;
  expectText: string | null;
  isError: boolean;
  text: string;
  json: string;
}
interface Run {
  canaries: Canary[];
  calls: CallOutput[];
  firstList: ListSessionsResult;
  pages: number;
  branchRows: number;
  projectRows: number;
  logs: string[];
  cacheFiles: number;
  cache: string;
  doctorCodes: number[];
  doctorOut: string[];
  doctorErr: string[];
  doctorHome: string;
  root: string;
  claudeDir: string;
}
interface Haystack {
  channel: string;
  text: string;
}
interface Needle {
  label: string;
  value: string;
}

/** Labels of the needles found in each haystack (lowercased comparison); never the values. */
function occurrences(needles: Needle[], haystacks: Haystack[]): { needle: string; channel: string }[] {
  const out: { needle: string; channel: string }[] = [];
  for (const h of haystacks) {
    const text = h.text.toLowerCase();
    for (const n of needles) if (text.includes(n.value.toLowerCase())) out.push({ needle: n.label, channel: h.channel });
  }
  return out;
}

const asNeedles = (cs: Canary[]): Needle[] => cs.map((c) => ({ label: c.kind, value: c.value }));
const ofKinds = (run: Run, kinds: CanaryKind[]): Canary[] => run.canaries.filter((c) => kinds.includes(c.kind));
const toolHaystacks = (run: Run): Haystack[] => run.calls.map((c) => ({ channel: c.channel, text: `${c.text}\n${c.json}` }));
const otherHaystacks = (run: Run): Haystack[] => [
  { channel: 'cache', text: run.cache },
  ...run.logs.map((text, i) => ({ channel: `harness log #${i}`, text })),
  ...run.doctorOut.map((text, i) => ({ channel: `doctor out #${i}`, text })),
  ...run.doctorErr.map((text, i) => ({ channel: `doctor err #${i}`, text })),
];

/** Every file under dir; an empty result on a file system error, whose message would carry a path. */
async function readTree(dir: string): Promise<{ files: number; text: string }> {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort();
    const parts = await Promise.all(files.map((f) => readFile(f, 'utf8')));
    return { files: files.length, text: parts.join('\n') };
  } catch (error) {
    if (!isFsError(error)) throw error;
    return { files: 0, text: '' };
  }
}

/** The transcript counts of the doctor's JSON output; null when it does not parse (the parse error would quote it). */
function parseTranscriptCounts(json: string | undefined): { main: unknown; subagents: unknown } | null {
  try {
    const parsed = JSON.parse(json ?? '') as { transcripts?: { main?: unknown; subagents?: unknown } };
    return { main: parsed.transcripts?.main, subagents: parsed.transcripts?.subagents };
  } catch {
    return null;
  }
}

/**
 * Runs the doctor with every agent-ledger dir pointing at the harness dirs and HOME at a temp dir:
 * twice on the server's warm cache, then once with an empty cache dir, so it parses every file itself.
 */
async function doctor(h: Harness): Promise<{ codes: number[]; out: string[]; err: string[]; home: string }> {
  const home = await mkdtemp(join(tmpdir(), 'agent-ledger-privacy-home-'));
  try {
    const out: string[] = [];
    const err: string[] = [];
    const io = (cacheDir: string): CliIo => ({
      env: {
        AGENT_LEDGER_CLAUDE_DIR: h.dirs.claudeDir,
        AGENT_LEDGER_CONFIG_DIR: h.dirs.configDir,
        AGENT_LEDGER_CACHE_DIR: cacheDir,
      },
      cwd: home,
      homedir: home,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    });
    const codes = [
      await runCli(['doctor'], io(h.dirs.cacheDir)),
      await runCli(['doctor', '--json'], io(h.dirs.cacheDir)),
      await runCli(['doctor'], io(join(home, 'cold-cache'))),
    ];
    return { codes, out, err, home };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function collect(mode: LabelMode): Promise<Run> {
  const h = await startHarness(fixture, { labels: mode, sessionIdEnv: IDS[0] });
  try {
    const calls: CallOutput[] = [];
    const call = async (
      tool: (typeof TOOL_NAMES)[number],
      args: Record<string, unknown>,
      expectError: boolean | string = false,
    ): Promise<Record<string, unknown> | undefined> => {
      const res = await h.call(tool, args);
      calls.push({
        channel: `${tool} #${calls.length}`,
        tool,
        expectError: expectError !== false,
        expectText: typeof expectError === 'string' ? expectError : null,
        isError: res.isError,
        text: res.text,
        json: JSON.stringify(res.structured ?? null),
      });
      return res.structured;
    };

    const firstList = (await call('list_sessions', {})) as ListSessionsResult;
    for (const sortBy of ['cost', 'start', 'duration']) await call('list_sessions', { sort_by: sortBy });
    let page = (await call('list_sessions', { limit: 1 })) as ListSessionsResult | undefined;
    let pages = 1;
    for (let guard = 0; page?.next_cursor && guard < 10; guard++) {
      page = (await call('list_sessions', { limit: 1, cursor: page.next_cursor })) as ListSessionsResult | undefined;
      pages++;
    }
    const firstRow = firstList.rows[0];
    const byBranch = (await call('list_sessions', { branch: firstRow?.branch ?? 'none' })) as ListSessionsResult | undefined;
    const byProject = (await call('list_sessions', { project: firstRow?.project ?? 'none' })) as ListSessionsResult | undefined;
    await call('list_sessions', { since: '2026-01-01', until: '2027-01-01' });
    for (const id of IDS) {
      await call('session_cost', { session_id: id, include_subagents: true });
      await call('session_cost', { session_id: id, include_subagents: false });
      await call('detect_loops', { session_id: id });
      await call('detect_loops', { session_id: id, min_repeats: 2, window: 5, include_subagents: false });
    }
    await call('session_cost', { session_id: 'current' });
    await call('compare_sessions', { a_session_ids: [IDS[0]], b_session_ids: [IDS[1], IDS[2]] });
    await call('session_cost', { session_id: 'zzzzzz' }, true);
    await call('session_cost', { session_id: 'abc' }, true);
    await call('detect_loops', { session_id: IDS[0], min_repeats: 3, window: 2 }, true);
    await call('list_sessions', { cursor: 'bogus' }, E_CURSOR);

    const doc = await doctor(h);
    const cache = await readTree(h.dirs.cacheDir);
    return {
      canaries: h.fixture.canaries,
      calls,
      firstList,
      pages,
      branchRows: byBranch?.rows.length ?? -1,
      projectRows: byProject?.rows.length ?? -1,
      logs: [...h.logs],
      cacheFiles: cache.files,
      cache: cache.text,
      doctorCodes: doc.codes,
      doctorOut: doc.out,
      doctorErr: doc.err,
      doctorHome: doc.home,
      root: h.dirs.root,
      claudeDir: h.dirs.claudeDir,
    };
  } finally {
    await h.close();
  }
}

describe('privacy canaries', () => {
  const runs = new Map<LabelMode, Run>();
  const run = (mode: LabelMode): Run => {
    const r = runs.get(mode);
    if (r === undefined) throw new Error(`no run for mode ${mode}`);
    return r;
  };

  beforeAll(async () => {
    for (const mode of MODES) runs.set(mode, await collect(mode));
  }, 120_000);

  it.each(MODES)('%s: tool outputs hold no content canary', (mode) => {
    const r = run(mode);
    for (const kind of never) {
      expect(r.canaries.filter((c) => c.kind === kind).length, `${kind} canaries planted`).toBeGreaterThan(0);
    }
    expect(new Set(r.calls.map((c) => c.tool))).toEqual(new Set(TOOL_NAMES));
    // 10 list calls (3 of them pages of one row), 4 calls per session, current, compare and 4 errors.
    expect(r.calls).toHaveLength(28);
    expect(r.pages).toBe(3);
    // The newest session has its own branch, and shares the project canary with the oldest one.
    expect([r.branchRows, r.projectRows]).toEqual([1, 2]);
    expect(r.calls.map((c) => ({ channel: c.channel, isError: c.isError }))).toEqual(
      r.calls.map((c) => ({ channel: c.channel, isError: c.expectError })),
    );
    for (const c of r.calls) {
      if (c.expectText !== null) expect(c.text === c.expectText, `${mode}: ${c.channel} error text`).toBe(true);
    }

    const hidden: CanaryKind[] = [...never];
    if (mode !== 'full') hidden.push('title');
    if (mode === 'none') hidden.push('branch', 'project');
    expect(occurrences(asNeedles(ofKinds(r, hidden)), toolHaystacks(r))).toEqual([]);
  });

  it('basic shows branch and project canaries, full shows the title, none shows p- labels', () => {
    const basic = run('basic');
    const shown = (r: Run, kind: CanaryKind): string[] =>
      [...new Set(occurrences(asNeedles(ofKinds(r, [kind])), toolHaystacks(r)).map((f) => f.needle))];
    expect(shown(basic, 'branch')).toEqual(['branch']);
    expect(shown(basic, 'project')).toEqual(['project']);

    const full = run('full');
    const titles = ofKinds(full, ['title']);
    expect(titles.length).toBe(IDS.length);
    const fullText = toolHaystacks(full).map((h) => h.text).join('\n');
    for (const [i, t] of titles.entries()) expect(fullText.includes(t.value), `title #${i} shown in full`).toBe(true);

    // The plain names a fixture sets (not canaries) stay hidden in none as well.
    const plain: Needle[] = [
      { label: 'side-branch', value: 'side-branch' },
      { label: 'beta-proj', value: 'beta-proj' },
    ];
    expect(occurrences(plain, toolHaystacks(run('none')))).toEqual([]);
    expect(occurrences(plain, toolHaystacks(basic)).map((f) => f.needle)).toContain('beta-proj');

    const rows = run('none').firstList.rows;
    expect(rows.length).toBe(IDS.length);
    for (const [i, row] of rows.entries()) {
      expect(/^p-[0-9a-f]{12}$/.test(row.project ?? ''), `none: row ${i} project label hashed`).toBe(true);
      expect(/^b-[0-9a-f]{12}$/.test(row.branch ?? ''), `none: row ${i} branch label hashed`).toBe(true);
    }
  });

  it('the cache holds no path, title or content canary', () => {
    for (const mode of MODES) {
      const r = run(mode);
      expect(r.cacheFiles, `${mode}: cache files`).toBeGreaterThan(0);
      // The cache holds the parsed summaries, so it names the models.
      expect(r.cache.includes('claude-opus-5-5'), `${mode}: cache holds summaries`).toBe(true);
      const needles = asNeedles(ofKinds(r, [...never, 'title']));
      expect(occurrences(needles, [{ channel: `${mode} cache`, text: r.cache }])).toEqual([]);
    }
  });

  it('logs and doctor output hold no canary of any kind', () => {
    for (const mode of MODES) {
      const r = run(mode);
      expect(r.doctorCodes, `${mode}: doctor exit codes`).toEqual([0, 0, 0]);
      expect(r.logs.length, `${mode}: harness logs`).toBeGreaterThan(0);
      expect(r.logs.some((l) => l.startsWith('agent-ledger ledger_loaded')), `${mode}: ledger_loaded logged`).toBe(true);
      // The cold run parsed every file: 3 main and 2 subagent transcripts, none from the cache.
      const cold = (r.doctorOut[2] ?? '').split('\n');
      expect(cold.includes('main_transcripts 3'), `${mode}: doctor out #2 counts 3 main transcripts`).toBe(true);
      const loaded = r.doctorErr.filter((l) => l.startsWith('agent-ledger ledger_loaded'));
      expect(loaded.length, `${mode}: one ledger_loaded per doctor run`).toBe(3);
      expect(loaded[2]?.includes('"parsed":5,"cache_hits":0'), `${mode}: the cold run parsed all 5 files`).toBe(true);
      // The doctor read the fixture: 3 main and 2 subagent transcripts.
      const lines = (r.doctorOut[0] ?? '').split('\n');
      expect(lines.includes('main_transcripts 3'), `${mode}: doctor out #0 counts 3 main transcripts`).toBe(true);
      const t = parseTranscriptCounts(r.doctorOut[1]);
      expect(t?.main === 3 && t.subagents === 2, `${mode}: doctor out #1 counts 3 main and 2 subagent transcripts`).toBe(true);
      const haystacks = otherHaystacks(r).filter((h) => h.channel !== 'cache');
      expect(occurrences(asNeedles(r.canaries), haystacks)).toEqual([]);
    }
  });

  it('no output, cache file, log or doctor output contains the fixture root path', () => {
    for (const mode of MODES) {
      const r = run(mode);
      const needles: Needle[] = [
        { label: 'fixture root', value: r.root },
        { label: 'claude dir', value: r.claudeDir },
        { label: 'moved cwd', value: MOVED_CWD },
        { label: 'moved cwd segment', value: 'moved-workdir' },
        { label: 'doctor home', value: r.doctorHome },
      ];
      expect(occurrences(needles, [...toolHaystacks(r), ...otherHaystacks(r)])).toEqual([]);
    }
  });
});
