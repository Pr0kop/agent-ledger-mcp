import { readFileSync } from 'node:fs';
import type { Transcript } from '../src/ledger.js';
import { parsePricing, type PricingTable } from '../src/pricing.js';
import type { FileSummary, ResponseEvent, TokenCounts, ToolResultEvent } from '../src/types.js';

export function loadTable(relative: string): PricingTable {
  const url = new URL(`../${relative}`, import.meta.url);
  return parsePricing(JSON.parse(readFileSync(url, 'utf8')));
}

export function tokens(p: Partial<TokenCounts>): TokenCounts {
  return { input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, ...p };
}

let nextMsgId = 0;

/** A complete file summary with no records, plus the given fields. */
export function fileSummary(p: Partial<FileSummary> = {}): FileSummary {
  return {
    v: 1,
    firstTs: null,
    lastTs: null,
    firstCwdBasename: null,
    firstGitBranch: null,
    version: null,
    responses: [],
    toolResults: [],
    humanTurns: [],
    turnDurationsMs: [],
    compactions: [],
    costState: null,
    stats: {
      lines: 0,
      malformed: 0,
      truncatedLast: false,
      syntheticLines: 0,
      recordTypes: {},
      missingFields: {},
      unknownUsageKeys: {},
      usageMismatch: 0,
      iterationTypes: {},
    },
    ...p,
  };
}

/** A complete transcript (main unless an agentId is given) that owns the given responses. */
export function transcript(
  owned: ResponseEvent[],
  p: { toolResults?: ToolResultEvent[]; path?: string; mtimeMs?: number; agentId?: string } = {},
): Transcript {
  return {
    kind: p.agentId === undefined ? 'main' : 'subagent',
    agentId: p.agentId ?? null,
    agentType: null,
    metaModel: null,
    spawnDepth: null,
    summary: fileSummary({ responses: owned, toolResults: p.toolResults ?? [] }),
    owned,
    sharedDropped: 0,
    mtimeMs: p.mtimeMs ?? 0,
    path: p.path ?? '/t/main.jsonl',
  };
}

export function response(
  model: string,
  usage: Partial<TokenCounts> | null,
  extra: Partial<ResponseEvent> = {},
): ResponseEvent {
  return {
    msgId: `m-${++nextMsgId}`,
    model,
    ts: null,
    usage: usage === null ? null : tokens(usage),
    speed: 'standard',
    webSearchRequests: 0,
    gitBranch: null,
    isSidechain: false,
    toolCalls: [],
    usageGaps: [],
    ...extra,
  };
}
