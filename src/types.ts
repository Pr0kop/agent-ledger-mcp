export type LabelMode = 'basic' | 'none' | 'full';

export interface TokenCounts {
  input: number;
  output: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
}

export interface ToolCallEvent {
  toolUseId: string;
  name: string;
  fingerprint: string;
}

export interface ResponseEvent {
  msgId: string;
  model: string;
  ts: string | null;
  usage: TokenCounts | null; // null: the assistant line had no message.usage
  speed: string; // usage.speed, 'standard' when absent
  webSearchRequests: number; // usage.server_tool_use.web_search_requests ?? 0
  gitBranch: string | null; // '' becomes null
  isSidechain: boolean;
  toolCalls: ToolCallEvent[]; // block order
}

export interface ToolResultEvent {
  toolUseId: string;
  isError: boolean;
  errorFingerprint: string | null;
}

export interface ModelUsageEntry {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreationEphemeral5mInputTokens: number | null;
  cacheCreationEphemeral1hInputTokens: number | null;
  webSearchRequests: number;
  costUSD: number;
}

export interface CostStateEvent {
  totalCostUSD: number;
  modelUsage: Record<string, ModelUsageEntry>;
}

export interface ParseStats {
  lines: number;
  malformed: number;
  truncatedLast: boolean;
  syntheticLines: number;
  recordTypes: Record<string, number>; // every record `type` seen ('(none)' when absent)
  missingFields: Record<string, number>; // keys from MISSING_FIELD_KEYS (exported by the parser)
  unknownUsageKeys: Record<string, number>; // message.usage keys outside USAGE_KEYS (exported by the parser)
  usageMismatch: number; // lines whose usage differs from the first line of the same message.id
}

export interface FileSummary {
  v: 1;
  firstTs: string | null;
  lastTs: string | null;
  firstCwdBasename: string | null; // basename only; the cwd itself is never stored
  firstGitBranch: string | null;
  version: string | null; // Claude Code version of the first record carrying one
  responses: ResponseEvent[]; // one per message.id, order of first line, '<synthetic>' excluded
  toolResults: ToolResultEvent[];
  humanTurns: string[]; // timestamps
  turnDurationsMs: number[];
  compactions: string[]; // timestamps
  costState: CostStateEvent | null; // last cost-state record of the file
  stats: ParseStats;
}
