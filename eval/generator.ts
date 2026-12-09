import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type CanaryKind =
  | 'prompt'
  | 'input'
  | 'output'
  | 'error'
  | 'path'
  | 'title'
  | 'branch'
  | 'project'
  | 'text'
  | 'thinking'
  | 'desc';
export interface Canary {
  kind: CanaryKind;
  value: string;
}
export interface FixtureSpec {
  seed: number;
  sessions: SessionSpec[];
}
export interface ModelUsageSpec {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreationEphemeral5mInputTokens: number;
  cacheCreationEphemeral1hInputTokens: number;
  thinkingTokens: number;
  webSearchRequests: number;
  costUSD: number;
}
export interface SessionSpec {
  id?: string;
  project?: string;
  start?: string;
  mtime?: string;
  title?: boolean | string;
  headRecords?: boolean;
  costState?: { totalCostUSD: number; modelUsage?: Record<string, Partial<ModelUsageSpec>> };
  main: Step[];
  subagents?: SubagentSpec[];
  toolResultsFile?: boolean;
}
export interface SubagentSpec {
  id: string;
  agentType: string;
  model: string;
  spawnDepth?: number;
  steps: Step[];
}
export type Step =
  | { human: 'string' | 'list' }
  | { response: ResponseSpec }
  | { turnDuration: number }
  | { compact: true }
  | { meta: true }
  | { unknown: string }
  | { malformed: true }
  | { truncated: true }
  | { wait: number };
export interface UsageSpec {
  input: number;
  output: number;
  cache_read?: number;
  cache_write_5m?: number;
  cache_write_1h?: number;
  web_search?: number;
}
export interface ToolSpec {
  name: string;
  input?: string;
  error?: string;
}
export interface ResponseSpec {
  model: string;
  usage?: UsageSpec | null;
  tools?: ToolSpec[];
  thinking?: boolean;
  text?: boolean;
  branch?: string;
  cwd?: string;
  speed?: string;
  id?: string;
}
export interface FixtureResult {
  root: string;
  claudeDir: string;
  sessions: { id: string; cwd: string; mainPath: string }[];
  canaries: Canary[];
}

type Rec = Record<string, unknown>;

const VERSION = '2.1.318';
const DEFAULT_START = '2026-11-01T10:00:00.000Z';
const STEP_MS = 1000;
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Rng {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = mulberry32(seed);
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  private pick(alphabet: string, n: number): string {
    let out = '';
    for (let i = 0; i < n; i++) out += alphabet[this.int(0, alphabet.length - 1)]!;
    return out;
  }
  letters(n: number): string {
    return this.pick('abcdefghijklmnopqrstuvwxyz', n);
  }
  alnum(n: number): string {
    return this.pick(ALNUM, n);
  }
  hex(n: number): string {
    return this.pick('0123456789abcdef', n);
  }
  uuid(): string {
    return `${this.hex(8)}-${this.hex(4)}-4${this.hex(3)}-${this.pick('89ab', 1)}${this.hex(3)}-${this.hex(12)}`;
  }
}

interface Ctx {
  rng: Rng;
  canaries: Canary[];
  canary(kind: CanaryKind): string;
  pathCanary(): string;
  projectCanary(): string;
}

function addMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

interface SessionCtx {
  id: string;
  cwd: string;
  branch(): string;
  inputByKey: Map<string, string>;
  errorByKey: Map<string, string>;
}

class TranscriptFile {
  readonly lines: string[] = [];
  tail: string | null = null;
  lastUuid: string | null = null;
  lastTs: string;
  private prev: string | null = null;

  constructor(
    private readonly ctx: Ctx,
    private readonly s: SessionCtx,
    private readonly sidechain: boolean,
    start: string,
  ) {
    this.lastTs = start;
  }

  envelope(type: string, ts: string, over: { cwd?: string; branch?: string } = {}): Rec {
    const uuid = this.ctx.rng.uuid();
    const rec: Rec = {
      type,
      uuid,
      parentUuid: this.prev,
      sessionId: this.s.id,
      timestamp: ts,
      version: VERSION,
      cwd: over.cwd ?? this.s.cwd,
      gitBranch: over.branch ?? this.s.branch(),
      isSidechain: this.sidechain,
      userType: 'external',
    };
    return rec;
  }

  push(rec: Rec): void {
    this.lines.push(JSON.stringify(rec));
    if (typeof rec.uuid === 'string') {
      this.prev = rec.uuid;
      this.lastUuid = rec.uuid;
    }
    if (typeof rec.timestamp === 'string') this.lastTs = rec.timestamp;
  }

  content(head: Rec[]): string {
    const all = [...head.map((r) => JSON.stringify(r)), ...this.lines];
    const body = all.map((l) => `${l}\n`).join('');
    return this.tail === null ? body : body + this.tail;
  }
}

/** The usage shape Claude Code writes: one `message` iteration equal to the top level, geo `global`. */
function usageRecord(u: UsageSpec, speed: string): Rec {
  const w5 = u.cache_write_5m ?? 0;
  const w1 = u.cache_write_1h ?? 0;
  const tokens = {
    input_tokens: u.input,
    output_tokens: u.output,
    cache_read_input_tokens: u.cache_read ?? 0,
    cache_creation_input_tokens: w5 + w1,
    cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 },
  };
  return {
    ...tokens,
    speed,
    service_tier: 'standard',
    server_tool_use: { web_search_requests: u.web_search ?? 0, web_fetch_requests: 0 },
    iterations: [{ type: 'message', ...tokens }],
    inference_geo: 'global',
  };
}

function renderSteps(ctx: Ctx, s: SessionCtx, file: TranscriptFile, steps: Step[], start: string, afterFirst?: () => void): void {
  const cut = steps.findIndex((step) => 'truncated' in step);
  if (cut !== -1 && cut !== steps.length - 1) throw new Error('a truncated step must be the last step of its transcript');
  let clock = start;
  steps.forEach((step, index) => {
    if ('human' in step) {
      const text = `Prompt ${ctx.canary('prompt')}`;
      const rec = file.envelope('user', clock);
      rec.message = { role: 'user', content: step.human === 'string' ? text : [{ type: 'text', text }] };
      file.push(rec);
    } else if ('response' in step) {
      renderResponse(ctx, s, file, step.response, clock);
    } else if ('turnDuration' in step) {
      const rec = file.envelope('system', clock);
      rec.subtype = 'turn_duration';
      rec.durationMs = step.turnDuration;
      file.push(rec);
    } else if ('compact' in step) {
      const boundary = file.envelope('system', clock);
      boundary.subtype = 'compact_boundary';
      file.push(boundary);
      const summary = file.envelope('user', clock);
      summary.isCompactSummary = true;
      summary.message = { role: 'user', content: `Summary ${ctx.canary('text')}` };
      file.push(summary);
    } else if ('meta' in step) {
      const rec = file.envelope('user', clock);
      rec.isMeta = true;
      rec.message = { role: 'user', content: `Meta ${ctx.canary('text')}` };
      file.push(rec);
    } else if ('unknown' in step) {
      const rec = file.envelope(step.unknown, clock);
      rec.text = ctx.canary('text');
      file.push(rec);
    } else if ('malformed' in step) {
      file.lines.push(`{"type": not json ${ctx.canary('text')}`);
    } else if ('truncated' in step) {
      // The message comes first so the planted canary survives the cut. No envelope fields: a
      // cwd or branch canary planted here could be cut off and then never appear in the file.
      const rec: Rec = {
        message: { role: 'user', content: `Cut ${ctx.canary('text')}` },
        type: 'user',
        uuid: ctx.rng.uuid(),
        sessionId: s.id,
        timestamp: clock,
      };
      const full = JSON.stringify(rec);
      file.tail = full.slice(0, Math.floor(full.length * 0.6));
    }
    if (index === 0 && afterFirst) afterFirst();
    clock = addMs(clock, STEP_MS);
    if ('wait' in step) clock = addMs(clock, step.wait);
  });
}

function renderResponse(ctx: Ctx, s: SessionCtx, file: TranscriptFile, r: ResponseSpec, ts: string): void {
  const rng = ctx.rng;
  const over = { cwd: r.cwd, branch: r.branch };
  const tools = r.tools ?? [];
  const requestId = `req_${rng.alnum(24)}`;
  const messageId = r.id ?? `msg_${rng.alnum(24)}`;
  const usage = r.usage === null ? undefined : usageRecord(r.usage ?? { input: 10, output: 10 }, r.speed ?? 'standard');
  const blocks: Rec[] = [];
  if (r.text === false && !r.thinking && tools.length === 0) {
    throw new Error('a response needs text, thinking or a tool call: text: false leaves it empty');
  }
  if (r.thinking) blocks.push({ type: 'thinking', thinking: `Thinking ${ctx.canary('thinking')}` });
  if (r.text ?? tools.length === 0) blocks.push({ type: 'text', text: `Text ${ctx.canary('text')}` });
  const calls: { id: string; tool: ToolSpec }[] = [];
  for (const tool of tools) {
    let inputCanary: string;
    if (tool.input === undefined) inputCanary = ctx.canary('input');
    else {
      let known = s.inputByKey.get(tool.input);
      if (known === undefined) {
        known = ctx.canary('input');
        s.inputByKey.set(tool.input, known);
      }
      inputCanary = known;
    }
    const id = `toolu_${rng.alnum(24)}`;
    calls.push({ id, tool });
    blocks.push({ type: 'tool_use', id, name: tool.name, input: { file_path: `/home/${ctx.pathCanary()}/src/${inputCanary}` } });
  }
  blocks.forEach((block, i) => {
    const rec = file.envelope('assistant', ts, over);
    rec.requestId = requestId;
    rec.apiBlockIndex = i;
    const message: Rec = { id: messageId, role: 'assistant', model: r.model, content: [block] };
    if (usage !== undefined) message.usage = usage;
    rec.message = message;
    file.push(rec);
  });
  if (calls.length === 0) return;
  const results: Rec[] = calls.map(({ id, tool }, i) => {
    let text: string;
    const block: Rec = { type: 'tool_result', tool_use_id: id };
    if (tool.error !== undefined) {
      let known = s.errorByKey.get(tool.error);
      if (known === undefined) {
        known = ctx.canary('error');
        s.errorByKey.set(tool.error, known);
      }
      text = `Error: ${known} failed at line ${rng.int(1, 9999)}`;
      block.is_error = true;
    } else {
      text = `Output ${ctx.canary('output')}`;
    }
    block.content = i % 2 === 0 ? text : [{ type: 'text', text }];
    return block;
  });
  const user = file.envelope('user', ts, over);
  user.message = { role: 'user', content: results };
  user.toolUseResult = `Result ${ctx.canary('output')}`;
  file.push(user);
}

function fullUsage(partial: Partial<ModelUsageSpec>): ModelUsageSpec {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheCreationEphemeral5mInputTokens: 0,
    cacheCreationEphemeral1hInputTokens: 0,
    thinkingTokens: 0,
    webSearchRequests: 0,
    costUSD: 0,
    ...partial,
  };
}

export async function writeFixture(root: string, spec: FixtureSpec): Promise<FixtureResult> {
  const rng = new Rng(spec.seed);
  const canaries: Canary[] = [];
  let pathValue: string | undefined;
  let projectValue: string | undefined;
  const make = (kind: CanaryKind): string => {
    const value = `cnry${kind}${rng.letters(10)}`;
    canaries.push({ kind, value });
    return value;
  };
  const ctx: Ctx = {
    rng,
    canaries,
    canary: make,
    pathCanary: () => (pathValue ??= make('path')),
    projectCanary: () => (projectValue ??= make('project')),
  };
  const claudeDir = join(root, 'claude');
  const result: FixtureResult = { root, claudeDir, sessions: [], canaries };

  for (const [si, sess] of spec.sessions.entries()) {
    const id = sess.id ?? rng.uuid();
    const project = sess.project ?? ctx.projectCanary();
    const cwd = `/home/${ctx.pathCanary()}/src/${project}`;
    let branchValue: string | undefined;
    const s: SessionCtx = {
      id,
      cwd,
      branch: () => (branchValue ??= `feature/${make('branch')}`),
      inputByKey: new Map(),
      errorByKey: new Map(),
    };
    const start = sess.start ?? addMs(DEFAULT_START, si * 3600 * 1000);
    const projectDir = join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(projectDir, { recursive: true });

    const main = new TranscriptFile(ctx, s, false, start);
    let titleDone = false;
    const writeTitle = (): void => {
      if (titleDone || sess.title === undefined || sess.title === false) return;
      titleDone = true;
      let title: string;
      if (typeof sess.title === 'string') {
        title = sess.title;
        // An empty title is written but cannot serve as a canary: every text contains it.
        if (title !== '') canaries.push({ kind: 'title', value: title });
      } else title = make('title');
      const rec = main.envelope('ai-title', main.lastTs);
      rec.aiTitle = title;
      main.push(rec);
    };
    renderSteps(ctx, s, main, sess.main, start, writeTitle);
    if (sess.main.length === 0) writeTitle();
    if (sess.costState) {
      const modelUsage: Record<string, ModelUsageSpec> = {};
      for (const [model, partial] of Object.entries(sess.costState.modelUsage ?? {})) modelUsage[model] = fullUsage(partial);
      const cost: Rec = { type: 'cost-state', totalCostUSD: sess.costState.totalCostUSD, modelUsage };
      main.lines.push(JSON.stringify(cost));
    }
    // A truncated step leaves its partial line in `tail`, written after the cost-state line.
    const head: Rec[] =
      sess.headRecords === false
        ? []
        : [
            { type: 'last-prompt', leafUuid: main.lastUuid, sessionId: id },
            { type: 'mode', mode: 'normal', sessionId: id },
            { type: 'permission-mode', permissionMode: 'default', sessionId: id },
          ];
    const mainPath = join(projectDir, `${id}.jsonl`);
    await writeFile(mainPath, main.content(head));
    const mtime = new Date(sess.mtime ?? main.lastTs);
    await utimes(mainPath, mtime, mtime);

    if (sess.subagents && sess.subagents.length > 0) {
      const subDir = join(projectDir, id, 'subagents');
      await mkdir(subDir, { recursive: true });
      for (const sub of sess.subagents) {
        const subStart = addMs(start, STEP_MS);
        const file = new TranscriptFile(ctx, s, true, subStart);
        renderSteps(ctx, s, file, sub.steps, subStart);
        const subPath = join(subDir, `agent-${sub.id}.jsonl`);
        await writeFile(subPath, file.content([]));
        const subTime = new Date(file.lastTs);
        await utimes(subPath, subTime, subTime);
        const meta = {
          agentType: sub.agentType,
          model: sub.model,
          toolUseId: `toolu_${rng.alnum(24)}`,
          spawnDepth: sub.spawnDepth ?? 1,
          isBuiltIn: true,
          finished: true,
          description: `Task ${make('desc')}`,
        };
        await writeFile(join(subDir, `agent-${sub.id}.meta.json`), JSON.stringify(meta));
      }
    }

    if (sess.toolResultsFile !== false) {
      const dir = join(projectDir, id, 'tool-results');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `toolu_${rng.alnum(24)}.txt`), `Output ${make('output')}\n`);
    }
    result.sessions.push({ id, cwd, mainPath });
  }
  return result;
}
