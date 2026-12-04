import { createReadStream } from 'node:fs';
import { canonicalJson, type Fingerprinter } from '../fingerprint.js';
import type {
  CostStateEvent,
  FileSummary,
  ModelUsageEntry,
  ResponseEvent,
  TokenCounts,
  ToolCallEvent,
  ToolResultEvent,
} from '../types.js';
import type { TranscriptAdapter } from './adapter.js';

export const PARSER_VERSION = 1; // bump on any FileSummary change

export const USAGE_KEYS: readonly string[] = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'cache_creation',
  'speed',
  'service_tier',
  'server_tool_use',
];

export const MISSING_FIELD_KEYS: readonly string[] = [
  'assistant.message.id',
  'assistant.message.model',
  'assistant.message.usage',
  'assistant.timestamp',
  'usage.input_tokens',
  'usage.output_tokens',
  'usage.cache_read_input_tokens',
  'usage.cache_creation_input_tokens',
  'tool_result.tool_use_id',
  'cost-state.totalCostUSD',
  'usage.cache_creation.split',
];

const OTHER = '(other)';
const SAFE_STAT = /^[A-Za-z0-9_.-]{1,40}$/;
const SAFE_MODEL = /^[A-Za-z0-9_.:()<> -]{1,60}$/;
const SAFE_TS = /^[0-9TZ:.+-]{10,40}$/;
const KNOWN_CACHE_CREATION_KEYS = ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'];
const KNOWN_SERVER_TOOL_KEYS = ['web_search_requests', 'web_fetch_requests'];
const SAFE_TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
// eslint-disable-next-line no-control-regex -- the control range is the point of this check
const SAFE_BRANCH = /^[^\u0000-\u001f\u007f]{1,200}$/;
const TITLE_MAX = 80;

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const safeStat = (value: string): string => (SAFE_STAT.test(value) ? value : OTHER);
const safeBranch = (value: unknown): string | null =>
  typeof value !== 'string' || value === '' ? null : SAFE_BRANCH.test(value) ? value : OTHER;
const safeModel = (value: string): string => (SAFE_MODEL.test(value) ? value : OTHER);

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function toRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries(map);
}

function timestampOf(record: Obj): string | null {
  const ts = record.timestamp;
  return typeof ts === 'string' && SAFE_TS.test(ts) && Number.isFinite(Date.parse(ts)) ? ts : null;
}

/** Splits a file into lines on the byte level so an unterminated final segment is known. */
async function* readLines(path: string): AsyncGenerator<{ text: string; terminated: boolean }> {
  let pending: Buffer[] = [];
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    let start = 0;
    for (;;) {
      const index = chunk.indexOf(10, start);
      if (index < 0) {
        if (start < chunk.length) pending.push(chunk.subarray(start));
        break;
      }
      pending.push(chunk.subarray(start, index));
      yield { text: Buffer.concat(pending).toString('utf8'), terminated: true };
      pending = [];
      start = index + 1;
    }
  }
  const rest = Buffer.concat(pending);
  if (rest.length > 0) yield { text: rest.toString('utf8'), terminated: false };
}

interface Draft {
  response: ResponseEvent;
  calls: { index: number; order: number; call: ToolCallEvent }[];
  firstUsage: string;
  toolIds: Set<string>;
}

function mapUsage(
  usage: Obj,
  missing: Map<string, number>,
  unknown: Map<string, number>,
): TokenCounts {
  const tokens = (key: string): number => {
    const value = usage[key];
    if (isNum(value)) return value;
    bump(missing, `usage.${key}`);
    return 0;
  };
  const input = tokens('input_tokens');
  const output = tokens('output_tokens');
  const cacheRead = tokens('cache_read_input_tokens');
  const total = usage.cache_creation_input_tokens;
  const totalOk = isNum(total);
  if (!totalOk) bump(missing, 'usage.cache_creation_input_tokens');

  let write5m: number;
  let write1h = 0;
  const split = usage.cache_creation;
  if (isObj(split)) {
    write5m = isNum(split.ephemeral_5m_input_tokens) ? split.ephemeral_5m_input_tokens : 0;
    write1h = isNum(split.ephemeral_1h_input_tokens) ? split.ephemeral_1h_input_tokens : 0;
    if (totalOk && write5m + write1h !== total) {
      write5m = Math.max(0, write5m + (total - write5m - write1h));
      bump(missing, 'usage.cache_creation.split');
    }
    for (const key of Object.keys(split)) {
      if (!KNOWN_CACHE_CREATION_KEYS.includes(key)) bump(unknown, safeStat(`cache_creation.${key}`));
    }
  } else {
    write5m = totalOk ? total : 0;
  }
  const tool = usage.server_tool_use;
  if (isObj(tool)) {
    for (const key of Object.keys(tool)) {
      if (!KNOWN_SERVER_TOOL_KEYS.includes(key)) bump(unknown, safeStat(`server_tool_use.${key}`));
    }
  }
  for (const key of Object.keys(usage)) {
    if (!USAGE_KEYS.includes(key)) bump(unknown, safeStat(key));
  }
  return { input, output, cache_read: cacheRead, cache_write_5m: write5m, cache_write_1h: write1h };
}

function errorText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isObj(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function readCostState(record: Obj): CostStateEvent | null {
  if (!isNum(record.totalCostUSD)) return null;
  const modelUsage = new Map<string, ModelUsageEntry>();
  if (isObj(record.modelUsage)) {
    for (const [rawModel, raw] of Object.entries(record.modelUsage)) {
      if (!isObj(raw)) continue;
      const num = (key: string): number => (isNum(raw[key]) ? raw[key] : 0);
      const nullable = (key: string): number | null => (isNum(raw[key]) ? raw[key] : null);
      const entry: ModelUsageEntry = {
        inputTokens: num('inputTokens'),
        outputTokens: num('outputTokens'),
        cacheReadInputTokens: num('cacheReadInputTokens'),
        cacheCreationInputTokens: num('cacheCreationInputTokens'),
        cacheCreationEphemeral5mInputTokens: nullable('cacheCreationEphemeral5mInputTokens'),
        cacheCreationEphemeral1hInputTokens: nullable('cacheCreationEphemeral1hInputTokens'),
        webSearchRequests: num('webSearchRequests'),
        costUSD: num('costUSD'),
      };
      const model = safeModel(rawModel);
      const prev = modelUsage.get(model);
      modelUsage.set(
        model,
        prev === undefined
          ? entry
          : {
              inputTokens: prev.inputTokens + entry.inputTokens,
              outputTokens: prev.outputTokens + entry.outputTokens,
              cacheReadInputTokens: prev.cacheReadInputTokens + entry.cacheReadInputTokens,
              cacheCreationInputTokens: prev.cacheCreationInputTokens + entry.cacheCreationInputTokens,
              cacheCreationEphemeral5mInputTokens: addNullable(
                prev.cacheCreationEphemeral5mInputTokens,
                entry.cacheCreationEphemeral5mInputTokens,
              ),
              cacheCreationEphemeral1hInputTokens: addNullable(
                prev.cacheCreationEphemeral1hInputTokens,
                entry.cacheCreationEphemeral1hInputTokens,
              ),
              webSearchRequests: prev.webSearchRequests + entry.webSearchRequests,
              costUSD: prev.costUSD + entry.costUSD,
            },
      );
    }
  }
  return { totalCostUSD: record.totalCostUSD, modelUsage: Object.fromEntries(modelUsage) };
}

async function parseFile(path: string, fp: Fingerprinter): Promise<FileSummary> {
  let lines = 0;
  let malformed = 0;
  let truncatedLast = false;
  let syntheticLines = 0;
  let usageMismatch = 0;
  const recordTypes = new Map<string, number>();
  const missing = new Map<string, number>();
  const unknownUsage = new Map<string, number>();

  let firstTs: string | null = null;
  let lastTs: string | null = null;
  let firstCwdBasename: string | null = null;
  let cwdSeen = false;
  let firstGitBranch: string | null = null;
  let version: string | null = null;
  const drafts = new Map<string, Draft>();
  const toolResults: ToolResultEvent[] = [];
  const humanTurns: string[] = [];
  const turnDurationsMs: number[] = [];
  const compactions: string[] = [];
  let costState: CostStateEvent | null = null;
  let order = 0;

  for await (const { text, terminated } of readLines(path)) {
    if (text.trim() === '') continue;
    lines++;
    let record: Obj | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObj(parsed)) record = parsed;
    } catch {
      record = null;
    }
    if (record === null) {
      if (terminated) malformed++;
      else truncatedLast = true;
      continue;
    }

    const type = typeof record.type === 'string' ? record.type : null;
    bump(recordTypes, type === null ? '(none)' : safeStat(type));

    const ts = timestampOf(record);
    if (ts !== null) {
      firstTs ??= ts;
      if (lastTs === null || Date.parse(ts) >= Date.parse(lastTs)) lastTs = ts;
    }
    if (!cwdSeen && typeof record.cwd === 'string' && record.cwd !== '') {
      cwdSeen = true;
      const segments = record.cwd.split(/[/\\]/).filter((s) => s !== '');
      firstCwdBasename = segments[segments.length - 1] ?? null;
    }
    firstGitBranch ??= safeBranch(record.gitBranch);
    if (version === null && typeof record.version === 'string' && record.version !== '') {
      version = safeStat(record.version);
    }

    if (type === 'assistant') {
      const message = isObj(record.message) ? record.message : null;
      const id = message?.id;
      const model = message?.model;
      if (model === '<synthetic>') {
        syntheticLines++;
        continue;
      }
      const idOk = typeof id === 'string' && SAFE_ID.test(id);
      if (!idOk) bump(missing, 'assistant.message.id');
      if (typeof model !== 'string' || model === '') bump(missing, 'assistant.message.model');
      if (message === null || !idOk || typeof id !== 'string' || typeof model !== 'string' || model === '') continue;

      const usageRaw = message.usage;
      let draft = drafts.get(id);
      if (draft === undefined) {
        let usage: TokenCounts | null = null;
        let speed = 'standard';
        let webSearchRequests = 0;
        if (isObj(usageRaw)) {
          usage = mapUsage(usageRaw, missing, unknownUsage);
          if (typeof usageRaw.speed === 'string' && usageRaw.speed !== '') speed = safeStat(usageRaw.speed);
          const tool = usageRaw.server_tool_use;
          if (isObj(tool) && isNum(tool.web_search_requests)) webSearchRequests = tool.web_search_requests;
        } else {
          bump(missing, 'assistant.message.usage');
        }
        if (ts === null) bump(missing, 'assistant.timestamp');
        draft = {
          response: {
            msgId: id,
            model: safeModel(model),
            ts,
            usage,
            speed,
            webSearchRequests,
            gitBranch: safeBranch(record.gitBranch),
            isSidechain: record.isSidechain === true,
            toolCalls: [],
          },
          calls: [],
          firstUsage: canonicalJson(usageRaw),
          toolIds: new Set(),
        };
        drafts.set(id, draft);
      } else if (canonicalJson(usageRaw) !== draft.firstUsage) {
        usageMismatch++;
      }

      const content = message.content;
      if (Array.isArray(content)) {
        const blockIndex = isNum(record.apiBlockIndex) ? record.apiBlockIndex : Number.MAX_SAFE_INTEGER;
        for (const block of content) {
          if (!isObj(block) || block.type !== 'tool_use' || typeof block.name !== 'string') continue;
          const toolUseId = typeof block.id === 'string' && SAFE_ID.test(block.id) ? block.id : '';
          if (toolUseId !== '') {
            if (draft.toolIds.has(toolUseId)) continue;
            draft.toolIds.add(toolUseId);
          }
          draft.calls.push({
            index: blockIndex,
            order: order++,
            call: {
              toolUseId,
              name: SAFE_TOOL.test(block.name) ? block.name : OTHER,
              fingerprint: fp.call(block.name, block.input ?? {}),
            },
          });
        }
      }
    } else if (type === 'user') {
      const message = isObj(record.message) ? record.message : null;
      const content = message?.content;
      let hasResult = false;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObj(block) || block.type !== 'tool_result') continue;
          hasResult = true;
          if (typeof block.tool_use_id !== 'string' || !SAFE_ID.test(block.tool_use_id)) {
            bump(missing, 'tool_result.tool_use_id');
            continue;
          }
          const isError = block.is_error === true;
          toolResults.push({
            toolUseId: block.tool_use_id,
            isError,
            errorFingerprint: isError ? fp.error(errorText(block.content)) : null,
          });
        }
      }
      const humanShape = typeof content === 'string' || (Array.isArray(content) && !hasResult);
      if (humanShape && record.isMeta !== true && record.isCompactSummary !== true && ts !== null) {
        humanTurns.push(ts);
      }
    } else if (type === 'system') {
      if (record.subtype === 'turn_duration' && isNum(record.durationMs)) turnDurationsMs.push(record.durationMs);
      else if (record.subtype === 'compact_boundary' && ts !== null) compactions.push(ts);
    } else if (type === 'cost-state') {
      const state = readCostState(record);
      if (state === null) bump(missing, 'cost-state.totalCostUSD');
      else costState = state;
    }
  }

  const responses: ResponseEvent[] = [];
  for (const draft of drafts.values()) {
    draft.calls.sort((a, b) => a.index - b.index || a.order - b.order);
    draft.response.toolCalls = draft.calls.map((c) => c.call);
    responses.push(draft.response);
  }

  return {
    v: 1,
    firstTs,
    lastTs,
    firstCwdBasename,
    firstGitBranch,
    version,
    responses,
    toolResults,
    humanTurns,
    turnDurationsMs,
    compactions,
    costState,
    stats: {
      lines,
      malformed,
      truncatedLast,
      syntheticLines,
      recordTypes: toRecord(recordTypes),
      missingFields: toRecord(missing),
      unknownUsageKeys: toRecord(unknownUsage),
      usageMismatch,
    },
  };
}

function cleanTitle(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  const cut = Array.from(collapsed).slice(0, TITLE_MAX).join('').trimEnd();
  return cut === '' ? null : cut;
}

async function readTitle(path: string): Promise<string | null> {
  let title: string | null = null;
  for await (const { text } of readLines(path)) {
    if (!text.includes('"ai-title"')) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObj(parsed) && parsed.type === 'ai-title' && typeof parsed.aiTitle === 'string') {
        const cleaned = cleanTitle(parsed.aiTitle);
        if (cleaned !== null) title = cleaned;
      }
    } catch {
      // A damaged line is not a title.
    }
  }
  return title;
}

export const claudeCodeAdapter: TranscriptAdapter = {
  name: 'claude-code',
  version: PARSER_VERSION,
  parseFile,
  readTitle,
};
