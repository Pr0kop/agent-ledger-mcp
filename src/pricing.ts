import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ResponseEvent, TokenCounts } from './types.js';

export interface PriceSet {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write_5m?: number;
  cache_write_1h?: number;
}
export interface PriceTier extends PriceSet {
  above_prompt_tokens: number;
}
export interface ModelPricing extends PriceSet {
  verified: boolean;
  fast?: PriceSet;
  tiers?: PriceTier[];
  web_search_per_1000?: number;
}
export interface PricingTable {
  as_of: string;
  source: string;
  web_search_per_1000?: number;
  models: Record<string, ModelPricing>;
}

const price = z.number().min(0, { error: 'price must be finite and >= 0' });

const priceSetShape = {
  input: price.optional(),
  output: price.optional(),
  cache_read: price.optional(),
  cache_write_5m: price.optional(),
  cache_write_1h: price.optional(),
};
const priceSet = z.strictObject(priceSetShape);
const tier = z.strictObject({ above_prompt_tokens: price, ...priceSetShape });
const modelShape = {
  ...priceSetShape,
  fast: priceSet.optional(),
  tiers: z.array(tier).optional(),
  web_search_per_1000: price.optional(),
};

const tableSchema = z.strictObject({
  as_of: z.string(),
  source: z.string(),
  web_search_per_1000: price.optional(),
  models: z.record(z.string(), z.strictObject({ verified: z.boolean(), ...modelShape })),
});

const overrideSchema = z.strictObject({
  as_of: z.string().optional(),
  source: z.string().optional(),
  web_search_per_1000: price.optional(),
  models: z
    .record(z.string(), z.strictObject({ verified: z.boolean().optional(), ...modelShape }))
    .optional(),
});

export function parsePricing(raw: unknown): PricingTable {
  return tableSchema.parse(raw);
}

export function mergePricing(base: PricingTable, override: unknown): PricingTable {
  const o = overrideSchema.parse(override);
  const models: Record<string, ModelPricing> = { ...base.models };
  for (const [name, fields] of Object.entries(o.models ?? {})) {
    const existing = Object.hasOwn(base.models, name) ? base.models[name] : undefined;
    const patch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    models[name] = { ...(existing ?? { verified: false }), ...patch };
  }
  const merged: PricingTable = { ...base, models };
  if (o.web_search_per_1000 !== undefined) merged.web_search_per_1000 = o.web_search_per_1000;
  return merged;
}

export async function loadPricing(
  base: PricingTable,
  overridePath: string,
): Promise<{ table: PricingTable; overrideInvalid: boolean }> {
  let text: string;
  try {
    text = await readFile(overridePath, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { table: base, overrideInvalid: false };
    return { table: base, overrideInvalid: true };
  }
  try {
    return { table: mergePricing(base, JSON.parse(text)), overrideInvalid: false };
  } catch {
    return { table: base, overrideInvalid: true };
  }
}

export function lookupModel(table: PricingTable, model: string): ModelPricing | null {
  const find = (id: string): ModelPricing | null =>
    Object.hasOwn(table.models, id) ? (table.models[id] ?? null) : null;
  return find(model) ?? find(model.replace(/-\d{8}$/, ''));
}

export interface ResponseCost {
  nano: number | null;
  writeNano: number;
  unpricedKey: string | null;
  unpricedCategory: string | null;
  missingUsage: boolean;
  unpricedWebSearch: number;
}

const CATEGORIES = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'] as const;

/** The prompt tier whose threshold the usage's prompt tokens exceed (the highest such), or null for base prices. */
function tierFor(model: ModelPricing, usage: TokenCounts): PriceTier | null {
  const prompt = usage.input + usage.cache_read + usage.cache_write_5m + usage.cache_write_1h;
  let chosen: PriceTier | null = null;
  for (const t of model.tiers ?? []) {
    if (t.above_prompt_tokens < prompt && (chosen === null || t.above_prompt_tokens > chosen.above_prompt_tokens)) {
      chosen = t;
    }
  }
  return chosen;
}

/**
 * What the tier adds over the base prices for a standard-speed usage, in nano-USD, rounded per
 * category like priceResponse; null when no tier applies or a needed base price is missing.
 */
export function tierSurchargeNano(model: ModelPricing, usage: TokenCounts): number | null {
  const tier = tierFor(model, usage);
  if (tier === null) return null;
  let nano = 0;
  for (const c of CATEGORIES) {
    const count = usage[c];
    if (count <= 0) continue;
    const base = model[c];
    if (base === undefined) return null;
    nano += Math.round(count * (tier[c] ?? base) * 1000) - Math.round(count * base * 1000);
  }
  return nano;
}

function effectivePrices(model: ModelPricing, speed: string, usage: TokenCounts): PriceSet | null {
  if (speed === 'fast') return model.fast ?? null;
  if (speed !== 'standard') return null;
  const chosen = tierFor(model, usage);
  if (chosen === null) return model;
  const merged: PriceSet = {};
  for (const c of CATEGORIES) {
    const v = chosen[c] ?? model[c];
    if (v !== undefined) merged[c] = v;
  }
  return merged;
}

export function priceResponse(r: ResponseEvent, table: PricingTable): ResponseCost {
  const blank: ResponseCost = {
    nano: null, writeNano: 0, unpricedKey: null, unpricedCategory: null, missingUsage: false, unpricedWebSearch: 0,
  };
  if (r.usage === null) return { ...blank, missingUsage: true };
  const speedKey = r.speed === 'standard' ? r.model : `${r.model} (${r.speed})`;
  const model = lookupModel(table, r.model);
  const prices = model === null ? null : effectivePrices(model, r.speed, r.usage);
  if (model === null || prices === null) return { ...blank, unpricedKey: speedKey };

  let nano = 0;
  let writeNano = 0;
  for (const c of CATEGORIES) {
    const count = r.usage[c];
    if (count <= 0) continue;
    const p = prices[c];
    if (p === undefined) return { ...blank, unpricedKey: speedKey, unpricedCategory: c };
    const part = Math.round(count * p * 1000);
    nano += part;
    if (c === 'cache_write_5m' || c === 'cache_write_1h') writeNano += part;
  }

  let unpricedWebSearch = 0;
  if (r.webSearchRequests > 0) {
    const perThousand = model.web_search_per_1000 ?? table.web_search_per_1000;
    if (perThousand === undefined) unpricedWebSearch = r.webSearchRequests;
    else nano += Math.round((r.webSearchRequests * perThousand * 1e9) / 1000);
  }
  return { ...blank, nano, writeNano, unpricedWebSearch };
}
