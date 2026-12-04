import { readFileSync } from 'node:fs';
import { parsePricing, type PricingTable } from '../src/pricing.js';
import type { ResponseEvent, TokenCounts } from '../src/types.js';

export function loadTable(relative: string): PricingTable {
  const url = new URL(`../${relative}`, import.meta.url);
  return parsePricing(JSON.parse(readFileSync(url, 'utf8')));
}

export function tokens(p: Partial<TokenCounts>): TokenCounts {
  return { input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, ...p };
}

export function response(
  model: string,
  usage: Partial<TokenCounts> | null,
  extra: Partial<ResponseEvent> = {},
): ResponseEvent {
  return {
    msgId: `m-${Math.random().toString(36).slice(2)}`,
    model,
    ts: null,
    usage: usage === null ? null : tokens(usage),
    speed: 'standard',
    webSearchRequests: 0,
    gitBranch: null,
    isSidechain: false,
    toolCalls: [],
    ...extra,
  };
}
