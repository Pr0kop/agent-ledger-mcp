import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFixture, type FixtureSpec, type SessionSpec, type Step } from '../eval/generator.js';

const roots: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-gen-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function readJsonl(path: string): Record<string, unknown>[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function session(main: Step[], extra: Partial<SessionSpec> = {}): FixtureSpec {
  return { seed: 7, sessions: [{ main, ...extra }] };
}

interface Msg {
  id: string;
  model: string;
  content: Record<string, unknown>[];
  usage?: Record<string, unknown>;
}

describe('generator', () => {
  it('writes one assistant line per content block with identical usage and message.id', async () => {
    const fx = await writeFixture(
      tmp(),
      session([
        {
          response: {
            model: 'claude-opus-5-5',
            thinking: true,
            text: true,
            tools: [{ name: 'Read' }, { name: 'Bash' }],
            usage: { input: 100, output: 50, cache_read: 7, cache_write_5m: 3, cache_write_1h: 4, web_search: 2 },
          },
        },
      ]),
    );
    const recs = readJsonl(fx.sessions[0]!.mainPath).filter((r) => r.timestamp !== undefined);
    const assistants = recs.filter((r) => r.type === 'assistant');
    expect(assistants).toHaveLength(4);
    expect(assistants.map((r) => r.apiBlockIndex)).toEqual([0, 1, 2, 3]);
    const msgs = assistants.map((r) => r.message as Msg);
    expect(new Set(msgs.map((m) => m.id)).size).toBe(1);
    expect(new Set(assistants.map((r) => r.requestId)).size).toBe(1);
    for (const m of msgs) expect(m.usage).toEqual(msgs[0]!.usage);
    expect(msgs[0]!.usage).toEqual({
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 7,
      cache_creation_input_tokens: 7,
      cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 4 },
      speed: 'standard',
      service_tier: 'standard',
      server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 },
      iterations: [
        {
          type: 'message',
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 7,
          cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 4 },
        },
      ],
      inference_geo: 'global',
    });
    expect(msgs.map((m) => m.content.map((b) => b.type))).toEqual([['thinking'], ['text'], ['tool_use'], ['tool_use']]);
    const tools = msgs.slice(2).map((m) => m.content[0]!);
    const toolIds = tools.map((t) => t.id as string);
    expect(toolIds.every((id) => /^toolu_[A-Za-z0-9]{24}$/.test(id))).toBe(true);
    const user = recs.filter((r) => r.type === 'user');
    expect(user).toHaveLength(1);
    const blocks = (user[0]!.message as { content: Record<string, unknown>[] }).content;
    expect(blocks.map((b) => b.type)).toEqual(['tool_result', 'tool_result']);
    expect(blocks.map((b) => b.tool_use_id)).toEqual(toolIds);
    expect(typeof user[0]!.toolUseResult).toBe('string');
    expect(blocks[0]!.content).toEqual(expect.any(String));
    expect(Array.isArray(blocks[1]!.content)).toBe(true);
  });

  it('gives every timestamped record the envelope fields', async () => {
    const fx = await writeFixture(tmp(), session([{ human: 'string' }, { response: { model: 'm' } }]));
    const recs = readJsonl(fx.sessions[0]!.mainPath).filter((r) => r.timestamp !== undefined);
    let prev: unknown = null;
    for (const r of recs) {
      expect(r.parentUuid).toBe(prev);
      prev = r.uuid;
      expect(r.version).toBe('2.1.318');
      expect(r.isSidechain).toBe(false);
      expect(r.userType).toBe('external');
      expect(r.sessionId).toBe(fx.sessions[0]!.id);
      expect(r.cwd).toBe(fx.sessions[0]!.cwd);
      expect(typeof r.gitBranch).toBe('string');
    }
    expect(recs[0]!.timestamp).toBe('2026-11-01T10:00:00.000Z');
    expect(recs[1]!.timestamp).toBe('2026-11-01T10:00:01.000Z');
  });

  it('is byte-identical for the same seed', async () => {
    const spec: FixtureSpec = {
      seed: 42,
      sessions: [
        {
          title: true,
          main: [{ human: 'list' }, { response: { model: 'm', tools: [{ name: 'Read', input: 'a' }, { name: 'Bash', error: 'e' }] } }],
          subagents: [{ id: 'abc', agentType: 'Explore', model: 'm', steps: [{ response: { model: 'm' } }] }],
          costState: { totalCostUSD: 1.5 },
        },
      ],
    };
    const a = tmp();
    const b = tmp();
    await writeFixture(a, spec);
    await writeFixture(b, spec);
    const fa = listFiles(a).map((f) => relative(a, f));
    const fb = listFiles(b).map((f) => relative(b, f));
    expect(fa).toEqual(fb);
    expect(fa.length).toBeGreaterThan(3);
    for (const rel of fa) {
      expect(readFileSync(join(a, rel)).equals(readFileSync(join(b, rel)))).toBe(true);
    }
  });

  it('changes ids and canaries with the seed', async () => {
    const steps: Step[] = [{ human: 'string' }];
    const a = await writeFixture(tmp(), { seed: 1, sessions: [{ main: steps }] });
    const b = await writeFixture(tmp(), { seed: 2, sessions: [{ main: steps }] });
    expect(a.sessions[0]!.id).not.toBe(b.sessions[0]!.id);
    expect(a.sessions[0]!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a.canaries.map((c) => c.value)).not.toEqual(b.canaries.map((c) => c.value));
    for (const c of a.canaries) expect(c.value).toMatch(new RegExp(`^cnry${c.kind}[a-z]{10}$`));
  });

  it('lays out main, subagent, meta and tool-results files', async () => {
    const root = tmp();
    const fx = await writeFixture(root, {
      seed: 3,
      sessions: [
        {
          id: 'sess-1',
          project: 'proj',
          main: [{ response: { model: 'm', tools: [{ name: 'Read' }] } }],
          subagents: [{ id: 'sub1', agentType: 'Explore', model: 'claude-opus-5-5', spawnDepth: 2, steps: [{ response: { model: 'm' } }] }],
        },
        { id: 'sess-2', main: [{ human: 'string' }], toolResultsFile: false },
      ],
    });
    expect(fx.claudeDir).toBe(join(root, 'claude'));
    const s1 = fx.sessions[0]!;
    expect(s1.cwd).toMatch(/^\/home\/cnrypath[a-z]{10}\/src\/proj$/);
    const dirName = s1.cwd.replace(/[^A-Za-z0-9]/g, '-');
    const projectDir = join(root, 'claude', 'projects', dirName);
    expect(s1.mainPath).toBe(join(projectDir, 'sess-1.jsonl'));
    const rels = listFiles(root).map((f) => relative(projectDir, f));
    expect(rels).toContain('sess-1.jsonl');
    expect(rels).toContain(join('sess-1', 'subagents', 'agent-sub1.jsonl'));
    expect(rels).toContain(join('sess-1', 'subagents', 'agent-sub1.meta.json'));
    expect(rels.some((r) => /^sess-1\/tool-results\/toolu_[A-Za-z0-9]+\.txt$/.test(r))).toBe(true);
    expect(rels.some((r) => r.startsWith('sess-2/'))).toBe(false);
    const meta = JSON.parse(readFileSync(join(projectDir, 'sess-1', 'subagents', 'agent-sub1.meta.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(meta).sort()).toEqual(['agentType', 'description', 'finished', 'isBuiltIn', 'model', 'spawnDepth', 'toolUseId']);
    expect(meta).toMatchObject({ agentType: 'Explore', model: 'claude-opus-5-5', spawnDepth: 2, isBuiltIn: true, finished: true });
    const sub = readJsonl(join(projectDir, 'sess-1', 'subagents', 'agent-sub1.jsonl'));
    expect(sub[0]!.isSidechain).toBe(true);
    expect(sub[0]!.sessionId).toBe('sess-1');
    expect(sub[0]!.type).toBe('assistant');
    expect(sub[0]!.timestamp).toBe('2026-11-01T10:00:01.000Z');
  });

  it('records every planted canary and plants all 11 kinds', async () => {
    const root = tmp();
    const fx = await writeFixture(root, {
      seed: 9,
      sessions: [
        {
          title: true,
          main: [
            { human: 'string' },
            { response: { model: 'm', thinking: true, text: true, tools: [{ name: 'Read', input: 'k' }, { name: 'Bash', error: 'x' }] } },
          ],
          subagents: [{ id: 's1', agentType: 'Explore', model: 'm', steps: [{ response: { model: 'm' } }] }],
        },
      ],
    });
    const all = listFiles(root).map((f) => readFileSync(f, 'utf8')).join('\n');
    expect(new Set(fx.canaries.map((c) => c.kind)).size).toBe(11);
    for (const c of fx.canaries) expect(all).toContain(c.value);
    expect(new Set(fx.canaries.map((c) => c.value)).size).toBe(fx.canaries.length);
  });

  it('gives identical input for the same input key and error text differing only in digits for the same error key', async () => {
    const fx = await writeFixture(
      tmp(),
      session([
        { response: { model: 'm', tools: [{ name: 'Read', input: 'a' }] } },
        { response: { model: 'm', tools: [{ name: 'Read', input: 'a' }, { name: 'Read', input: 'b' }, { name: 'Read' }, { name: 'Read' }] } },
        { response: { model: 'm', tools: [{ name: 'Bash', error: 'e' }] } },
        { response: { model: 'm', tools: [{ name: 'Bash', error: 'e' }] } },
        { response: { model: 'm', tools: [{ name: 'Bash', error: 'e' }] } },
      ]),
    );
    const recs = readJsonl(fx.sessions[0]!.mainPath);
    const uses = recs
      .filter((r) => r.type === 'assistant')
      .map((r) => (r.message as Msg).content[0]!)
      .filter((b) => b.type === 'tool_use');
    const inputs = uses.slice(0, 5).map((u) => JSON.stringify(u.input));
    expect(inputs[0]).toBe(inputs[1]);
    expect(new Set(inputs).size).toBe(4);
    expect(inputs[0]).toMatch(/^\{"file_path":"\/home\/cnrypath[a-z]{10}\/src\/cnryinput[a-z]{10}"\}$/);
    const results = recs
      .filter((r) => r.type === 'user')
      .flatMap((r) => (r.message as { content: Record<string, unknown>[] }).content)
      .filter((b) => b.is_error === true)
      .map((b) => b.content as string);
    expect(results).toHaveLength(3);
    for (const text of results) expect(text).toMatch(/^Error: cnryerror[a-z]{10} failed at line \d+$/);
    const norm = results.map((t) => t.replace(/\d+/g, '#'));
    expect(new Set(norm).size).toBe(1);
    expect(new Set(results).size).toBeGreaterThan(1);
  });

  it('writes malformed lines and a truncated last line without newline', async () => {
    const fx = await writeFixture(
      tmp(),
      session([{ human: 'string' }, { malformed: true }, { unknown: 'weird-type' }, { truncated: true }], { costState: { totalCostUSD: 1 } }),
    );
    const raw = readFileSync(fx.sessions[0]!.mainPath, 'utf8');
    expect(raw.endsWith('\n')).toBe(false);
    const lines = raw.split('\n');
    const bad = lines.filter((l) => {
      try {
        JSON.parse(l);
        return false;
      } catch {
        return true;
      }
    });
    expect(bad).toHaveLength(2);
    expect(lines[lines.length - 1]).toBe(bad[1]);
    expect(lines[lines.length - 2]).toContain('"cost-state"');
    expect(bad[0]).toMatch(/cnrytext[a-z]{10}/);
    expect(lines.length - bad.length).toBeGreaterThan(4);
  });

  it('writes the unknown, meta, compact and turn duration records', async () => {
    const fx = await writeFixture(tmp(), session([{ unknown: 'weird-type' }, { meta: true }, { compact: true }, { turnDuration: 4321 }]));
    const recs = readJsonl(fx.sessions[0]!.mainPath).filter((r) => r.timestamp !== undefined);
    expect(recs.map((r) => r.type)).toEqual(['weird-type', 'user', 'system', 'user', 'system']);
    expect(recs[0]!.text).toMatch(/^cnrytext/);
    expect(recs[1]!.isMeta).toBe(true);
    expect(recs[2]).toMatchObject({ subtype: 'compact_boundary' });
    expect(recs[3]!.isCompactSummary).toBe(true);
    expect(recs[4]).toMatchObject({ subtype: 'turn_duration', durationMs: 4321 });
  });

  it('writes human prompts as a string or a text list', async () => {
    const fx = await writeFixture(tmp(), session([{ human: 'string' }, { human: 'list' }]));
    const recs = readJsonl(fx.sessions[0]!.mainPath).filter((r) => r.type === 'user');
    const c0 = (recs[0]!.message as { content: unknown }).content;
    const c1 = (recs[1]!.message as { content: unknown }).content;
    expect(c0).toMatch(/cnryprompt[a-z]{10}/);
    expect(c1).toEqual([{ type: 'text', text: expect.stringMatching(/cnryprompt[a-z]{10}/) as string }]);
  });

  it('omits message.usage when usage is null', async () => {
    const fx = await writeFixture(tmp(), session([{ response: { model: 'm', usage: null } }]));
    const a = readJsonl(fx.sessions[0]!.mainPath).find((r) => r.type === 'assistant')!;
    expect('usage' in (a.message as object)).toBe(false);
  });

  it('writes the cost-state record with the given totals', async () => {
    const fx = await writeFixture(
      tmp(),
      session([{ human: 'string' }], { costState: { totalCostUSD: 2.5, modelUsage: { 'claude-opus-5-5': { inputTokens: 5, costUSD: 1.25 } } } }),
    );
    const recs = readJsonl(fx.sessions[0]!.mainPath);
    const last = recs[recs.length - 1]!;
    expect(last).toEqual({
      type: 'cost-state',
      totalCostUSD: 2.5,
      modelUsage: {
        'claude-opus-5-5': {
          inputTokens: 5,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheCreationEphemeral5mInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
          thinkingTokens: 0,
          webSearchRequests: 0,
          costUSD: 1.25,
        },
      },
    });
  });

  it('sets the main file mtime from spec.mtime and otherwise from the last record', async () => {
    const fx = await writeFixture(tmp(), {
      seed: 5,
      sessions: [
        { mtime: '2026-11-05T12:00:00.000Z', main: [{ human: 'string' }] },
        { start: '2026-11-02T00:00:00.000Z', main: [{ human: 'string' }, { human: 'string' }] },
      ],
    });
    expect(statSync(fx.sessions[0]!.mainPath).mtime.toISOString()).toBe('2026-11-05T12:00:00.000Z');
    expect(statSync(fx.sessions[1]!.mainPath).mtime.toISOString()).toBe('2026-11-02T00:00:01.000Z');
  });

  it('sets a subagent file mtime from its last record', async () => {
    const fx = await writeFixture(tmp(), {
      seed: 6,
      sessions: [
        {
          id: 'sess-s',
          start: '2026-11-03T00:00:00.000Z',
          main: [{ human: 'string' }],
          subagents: [{ id: 'sub1', agentType: 'Explore', model: 'm', steps: [{ response: { model: 'm' } }, { human: 'string' }, { human: 'string' }] }],
        },
      ],
    });
    const subPath = join(dirname(fx.sessions[0]!.mainPath), 'sess-s', 'subagents', 'agent-sub1.jsonl');
    const last = readJsonl(subPath).at(-1)!;
    // The subagent clock starts one step after the session and advances one step per record.
    expect(last.timestamp).toBe('2026-11-03T00:00:03.000Z');
    expect(statSync(subPath).mtime.toISOString()).toBe(last.timestamp);
  });

  it('writes a <synthetic> response like any other, with its usage', async () => {
    const fx = await writeFixture(tmp(), session([{ response: { model: '<synthetic>', usage: { input: 0, output: 0 } } }]));
    const lines = readJsonl(fx.sessions[0]!.mainPath).filter((r) => r.type === 'assistant');
    expect(lines).toHaveLength(1);
    const message = lines[0]!.message as { model: string; usage: { input_tokens: number; output_tokens: number } };
    expect(message.model).toBe('<synthetic>');
    expect(message.usage).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });

  it('advances the clock by 1000 ms per step and by wait ms in addition', async () => {
    const fx = await writeFixture(tmp(), session([{ human: 'string' }, { wait: 5000 }, { human: 'string' }]));
    const recs = readJsonl(fx.sessions[0]!.mainPath).filter((r) => r.timestamp !== undefined);
    expect(recs.map((r) => r.timestamp)).toEqual(['2026-11-01T10:00:00.000Z', '2026-11-01T10:00:07.000Z']);
  });

  it('omits the three head records with headRecords: false', async () => {
    const withHead = await writeFixture(tmp(), session([{ human: 'string' }, { response: { model: 'm' } }]));
    const recs = readJsonl(withHead.sessions[0]!.mainPath);
    const id = withHead.sessions[0]!.id;
    const body = recs.slice(3);
    expect(recs.slice(0, 3)).toEqual([
      { type: 'last-prompt', leafUuid: body[body.length - 1]!.uuid, sessionId: id },
      { type: 'mode', mode: 'normal', sessionId: id },
      { type: 'permission-mode', permissionMode: 'default', sessionId: id },
    ]);
    const without = await writeFixture(tmp(), session([{ human: 'string' }], { headRecords: false }));
    const first = readJsonl(without.sessions[0]!.mainPath)[0]!;
    expect(first.timestamp).toBe('2026-11-01T10:00:00.000Z');
  });

  it('points last-prompt at the last complete record with a uuid', async () => {
    const fx = await writeFixture(tmp(), session([{ human: 'string' }, { truncated: true }], { costState: { totalCostUSD: 1 } }));
    const lines = readFileSync(fx.sessions[0]!.mainPath, 'utf8').split('\n');
    const recs = lines.slice(0, -1).map((l) => JSON.parse(l) as Record<string, unknown>);
    const withUuid = recs.filter((r) => r.type !== 'last-prompt' && typeof r.uuid === 'string');
    expect(recs[0]!.leafUuid).toBe(withUuid[withUuid.length - 1]!.uuid);
  });

  it('plants and records canaries in truncated, malformed, compact, meta and unknown steps, each found in the files', async () => {
    const root = tmp();
    const fx = await writeFixture(root, {
      seed: 10,
      sessions: [
        {
          main: [{ compact: true }, { meta: true }, { unknown: 'weird-type' }, { malformed: true }, { truncated: true }],
        },
      ],
    });
    const raw = readFileSync(fx.sessions[0]!.mainPath, 'utf8');
    const texts = fx.canaries.filter((c) => c.kind === 'text').map((c) => c.value);
    // One per step: compact summary, meta, unknown, malformed, truncated.
    expect(texts).toHaveLength(5);
    for (const value of texts) expect(raw).toContain(value);
    const all = listFiles(root).map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const c of fx.canaries) expect(all).toContain(c.value);
    const tail = raw.slice(raw.lastIndexOf('\n') + 1);
    expect(tail).toContain(texts[4]!);
    // The truncated line carries no cwd or branch, so no canary is planted that the cut could remove.
    expect(tail).not.toContain('"cwd"');
    expect(tail).not.toContain('"gitBranch"');
  });

  it('rejects a truncated step that is not last, and a response with nothing in it', async () => {
    await expect(writeFixture(tmp(), session([{ truncated: true }, { human: 'string' }]))).rejects.toThrow(
      'a truncated step must be the last step of its transcript',
    );
    await expect(writeFixture(tmp(), session([{ response: { model: 'm', text: false } }]))).rejects.toThrow(
      'a response needs text, thinking or a tool call',
    );
    // text: false is fine with thinking or a tool call.
    await expect(writeFixture(tmp(), session([{ response: { model: 'm', text: false, thinking: true } }]))).resolves.toBeDefined();
    await expect(writeFixture(tmp(), session([{ response: { model: 'm', text: false, tools: [{ name: 'Read' }] } }]))).resolves.toBeDefined();
  });

  it('writes an empty title as a title record without recording it as a canary', async () => {
    const fx = await writeFixture(tmp(), session([{ human: 'string' }], { title: '' }));
    const t = readJsonl(fx.sessions[0]!.mainPath).find((r) => r.type === 'ai-title');
    expect(t?.aiTitle).toBe('');
    expect(fx.canaries.filter((c) => c.kind === 'title')).toEqual([]);
    const none = await writeFixture(tmp(), session([{ human: 'string' }], { title: false }));
    expect(readJsonl(none.sessions[0]!.mainPath).find((r) => r.type === 'ai-title')).toBeUndefined();
  });

  it('writes the ai-title record after the first step and keeps a given title verbatim', async () => {
    const fx = await writeFixture(tmp(), session([{ human: 'string' }, { human: 'string' }], { title: 'Fix the login bug' }));
    const recs = readJsonl(fx.sessions[0]!.mainPath).filter((r) => r.timestamp !== undefined);
    expect(recs.map((r) => r.type)).toEqual(['user', 'ai-title', 'user']);
    expect(recs[1]!.aiTitle).toBe('Fix the login bug');
    expect(fx.canaries).toContainEqual({ kind: 'title', value: 'Fix the login bug' });
    const generated = await writeFixture(tmp(), session([{ human: 'string' }], { title: true }));
    const t = readJsonl(generated.sessions[0]!.mainPath).find((r) => r.type === 'ai-title')!;
    expect(t.aiTitle).toMatch(/^cnrytitle[a-z]{10}$/);
  });

  it('applies response overrides for branch, cwd, speed and id', async () => {
    const fx = await writeFixture(
      tmp(),
      session([{ response: { model: 'm', branch: 'main', cwd: '/x/y', speed: 'fast', id: 'msg_shared' } }]),
    );
    const a = readJsonl(fx.sessions[0]!.mainPath).find((r) => r.type === 'assistant')!;
    expect(a.gitBranch).toBe('main');
    expect(a.cwd).toBe('/x/y');
    expect((a.message as Msg).id).toBe('msg_shared');
    expect((a.message as Msg).usage).toMatchObject({ speed: 'fast' });
  });
});
