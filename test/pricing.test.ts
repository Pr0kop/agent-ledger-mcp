import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  loadPricing,
  lookupModel,
  mergePricing,
  parsePricing,
  priceResponse,
  type PricingTable,
} from '../src/pricing.js';
import { loadTable, response as r } from './helpers.js';

const seed = loadTable('pricing.json');
const roots: string[] = [];
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const evalTable = loadTable('eval/pricing.eval.json');
const noWebPrice: PricingTable = { ...seed, web_search_per_1000: undefined };

describe('pricing table', () => {
  it('seed table has the exact prices, all verified', () => {
    expect(seed.as_of).toBe('2026-12-09');
    expect(seed.source).toBe('https://www.anthropic.com/pricing');
    expect(seed.web_search_per_1000).toBe(10);
    expect(seed.models['claude-opus-5-5']).toEqual({
      verified: true, input: 4, output: 20, cache_read: 0.2, cache_write_5m: 5, cache_write_1h: 8,
    });
    expect(seed.models['claude-sonnet-5-5']).toEqual({
      verified: true, input: 2, output: 10, cache_read: 0.1, cache_write_5m: 2.5, cache_write_1h: 4,
    });
    expect(seed.models['claude-opus-4-8']).toEqual({
      verified: true, input: 5, output: 25, cache_read: 0.5, cache_write_5m: 6.25, cache_write_1h: 10,
    });
    expect(seed.models['claude-fable-5-2']).toEqual({
      verified: true, input: 8, output: 40, cache_read: 0.2, cache_write_5m: 10, cache_write_1h: 16,
    });
    // Haiku's base and tier prices were checked against Claude Code's recorded costs.
    expect(seed.models['claude-haiku-5-5']).toEqual({
      verified: true, input: 0.1, output: 0.5, cache_read: 0.01, cache_write_5m: 0.125, cache_write_1h: 0.2,
      tiers: [{ above_prompt_tokens: 100000, input: 0.5, output: 2.5, cache_read: 0.05, cache_write_5m: 0.625, cache_write_1h: 1 }],
    });
    expect(Object.keys(seed.models)).toHaveLength(5);
    expect(Object.values(seed.models).every((m) => m.verified)).toBe(true);
  });

  it('eval table keeps its frozen prices and adds fast prices to opus', () => {
    expect(evalTable.source).toBe('synthetic eval table');
    expect(evalTable.web_search_per_1000).toBeUndefined();
    expect(evalTable.models['claude-opus-5-5']?.fast).toEqual({
      input: 24, output: 120, cache_read: 1.2, cache_write_5m: 30, cache_write_1h: 48,
    });
    expect(evalTable.models['claude-sonnet-5-5']).toEqual(seed.models['claude-sonnet-5-5']);
  });

  it('parsePricing rejects negative or non-numeric prices', () => {
    const bad = (input: unknown) => ({
      as_of: 'x', source: 'y', models: { m: { verified: true, input } },
    });
    expect(() => parsePricing(bad(-1))).toThrow();
    expect(() => parsePricing(bad('3'))).toThrow();
    expect(() => parsePricing(bad(Infinity))).toThrow();
    expect(() => parsePricing(bad(null))).toThrow();
    expect(() => parsePricing({ models: {} })).toThrow();
    expect(() => parsePricing(bad(3))).not.toThrow();
  });

  it('mergePricing overlays fields and adds models', () => {
    const merged = mergePricing(seed, {
      models: {
        'claude-opus-5-5': { input: 3 },
        'claude-new-1': { input: 1, output: 2 },
      },
    });
    expect(merged.models['claude-opus-5-5']).toEqual({ ...seed.models['claude-opus-5-5'], input: 3 });
    expect(merged.models['claude-new-1']).toEqual({ verified: false, input: 1, output: 2 });
    expect(merged.models['claude-sonnet-5-5']).toBe(seed.models['claude-sonnet-5-5']);
    expect(merged.as_of).toBe(seed.as_of);
    expect(seed.models['claude-opus-5-5']?.input).toBe(4);
  });

  it('mergePricing lets an override set web search prices and verified', () => {
    const merged = mergePricing(seed, {
      web_search_per_1000: 10,
      models: { 'claude-fable-5-2': { verified: true } },
    });
    expect(merged.web_search_per_1000).toBe(10);
    expect(merged.models['claude-fable-5-2']?.verified).toBe(true);
    expect(merged.models['claude-fable-5-2']?.input).toBe(8);
  });

  it('loadPricing ignores a missing override and flags an invalid one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'al-pricing-'));
    roots.push(dir);
    expect(await loadPricing(seed, join(dir, 'none.json'))).toEqual({ table: seed, overrideInvalid: false });

    const badJson = join(dir, 'bad.json');
    writeFileSync(badJson, '{nope');
    expect(await loadPricing(seed, badJson)).toEqual({ table: seed, overrideInvalid: true });

    const badSchema = join(dir, 'schema.json');
    writeFileSync(badSchema, JSON.stringify({ models: { 'claude-opus-5-5': { input: -2 } } }));
    expect(await loadPricing(seed, badSchema)).toEqual({ table: seed, overrideInvalid: true });

    expect(await loadPricing(seed, dir)).toEqual({ table: seed, overrideInvalid: true });

    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify({ models: { 'claude-opus-5-5': { input: 3 } } }));
    const loaded = await loadPricing(seed, good);
    expect(loaded.overrideInvalid).toBe(false);
    expect(loaded.table.models['claude-opus-5-5']?.input).toBe(3);
  });

  it('lookupModel strips a trailing date suffix', () => {
    expect(lookupModel(seed, 'claude-opus-5-5-20261115')).toBe(seed.models['claude-opus-5-5']);
    expect(lookupModel(seed, 'claude-opus-5-5')).toBe(seed.models['claude-opus-5-5']);
    expect(lookupModel(seed, 'claude-opus-5-5x')).toBeNull();
    expect(lookupModel(seed, 'toString')).toBeNull();
  });
});

describe('priceResponse', () => {
  it('prices all five categories', () => {
    expect(
      priceResponse(
        r('claude-opus-5-5', { input: 1000, output: 500, cache_read: 20000, cache_write_5m: 2000, cache_write_1h: 1000 }),
        seed,
      ),
    ).toMatchObject({ nano: 36_000_000, writeNano: 18_000_000, unpricedKey: null, unpricedCategory: null });
  });

  it('prices a date-suffixed model id with the base prices', () => {
    const cost = priceResponse(r('claude-opus-5-5-20261115', { input: 1000, output: 100 }), seed);
    expect(cost.nano).toBe(6_000_000);
    expect(cost.unpricedKey).toBeNull();
  });

  it('selects the haiku tier strictly above 100K prompt tokens', () => {
    expect(priceResponse(r('claude-haiku-5-5', { input: 50000, output: 1000 }), seed).nano).toBe(5_500_000);
    expect(priceResponse(r('claude-haiku-5-5', { input: 150000, output: 1000 }), seed).nano).toBe(77_500_000);
    expect(priceResponse(r('claude-haiku-5-5', { input: 100000, output: 0 }), seed).nano).toBe(10_000_000);
  });

  it('prices haiku cache categories in both tiers', () => {
    const all = { input: 1000, output: 1000, cache_read: 40000, cache_write_5m: 8000, cache_write_1h: 4000 };
    // base: 1000*0.1 + 1000*0.5 + 40000*0.01 + 8000*0.125 + 4000*0.2 = 2800 nano-USD per token unit
    expect(priceResponse(r('claude-haiku-5-5', all), seed)).toMatchObject({ nano: 2_800_000, writeNano: 1_800_000 });
    const big = { ...all, cache_read: 140000 };
    // tier: 1000*0.5 + 1000*2.5 + 140000*0.05 + 8000*0.625 + 4000*1 = 19000
    expect(priceResponse(r('claude-haiku-5-5', big), seed)).toMatchObject({ nano: 19_000_000, writeNano: 9_000_000 });
  });

  it('picks the largest of two matching tiers and falls back to the base price for a field the tier omits', () => {
    const table = parsePricing({
      as_of: 'x',
      source: 'y',
      models: {
        m: {
          verified: true, input: 1, output: 2, cache_read: 0.5,
          tiers: [{ above_prompt_tokens: 200, input: 5 }, { above_prompt_tokens: 100, input: 3, cache_read: 0.7 }],
        },
      },
    });
    // prompt 150: the 100 tier; input 3 and cache_read 0.7 from the tier, output 2 from the base
    expect(priceResponse(r('m', { input: 100, output: 10, cache_read: 50 }), table).nano).toBe(100 * 3000 + 10 * 2000 + 50 * 700);
    // prompt 250: the 200 tier; input 5 from it, cache_read 0.5 and output 2 from the base
    expect(priceResponse(r('m', { input: 200, output: 10, cache_read: 50 }), table).nano).toBe(200 * 5000 + 10 * 2000 + 50 * 500);
  });

  it('leaves a response unpriced when a used category has no price', () => {
    const cost = priceResponse(r('claude-mystery-9', { input: 1000, cache_read: 5000 }), mergePricing(seed, { models: { 'claude-mystery-9': { input: 1 } } }));
    expect(cost).toMatchObject({
      nano: null, unpricedKey: 'claude-mystery-9', unpricedCategory: 'cache_read', missingUsage: false,
    });
  });

  it('prices fast speed only with explicit fast prices', () => {
    expect(
      priceResponse(r('claude-opus-5-5', { input: 1000, output: 100 }, { speed: 'fast' }), evalTable).nano,
    ).toBe(36_000_000);
    expect(priceResponse(r('claude-opus-5-5', { input: 1000, output: 100 }, { speed: 'fast' }), seed))
      .toMatchObject({ nano: null, unpricedKey: 'claude-opus-5-5 (fast)', unpricedCategory: null });
    expect(priceResponse(r('claude-sonnet-5-5', { input: 1000, output: 100 }, { speed: 'fast' }), evalTable))
      .toMatchObject({ nano: null, unpricedKey: 'claude-sonnet-5-5 (fast)', unpricedCategory: null });
    expect(priceResponse(r('claude-opus-5-5', { input: 1000 }, { speed: 'turbo' }), seed))
      .toMatchObject({ nano: null, unpricedKey: 'claude-opus-5-5 (turbo)' });
  });

  it('reports unknown models and missing usage', () => {
    expect(priceResponse(r('claude-mystery-9', { input: 1000, output: 1000 }), seed))
      .toMatchObject({ nano: null, unpricedKey: 'claude-mystery-9', unpricedCategory: null, missingUsage: false });
    expect(priceResponse(r('claude-opus-5-5', null), seed)).toMatchObject({
      nano: null, missingUsage: true, unpricedKey: null, unpricedCategory: null,
    });
  });

  it('prices web search when a price exists and reports it otherwise', () => {
    const req = r('claude-opus-5-5', { input: 1000, output: 100 }, { webSearchRequests: 3 });
    expect(priceResponse(req, seed)).toMatchObject({ nano: 36_000_000, unpricedWebSearch: 0 });
    expect(priceResponse(req, noWebPrice)).toMatchObject({ nano: 6_000_000, unpricedWebSearch: 3 });
    const perModel = mergePricing(noWebPrice, { models: { 'claude-opus-5-5': { web_search_per_1000: 20 } } });
    expect(priceResponse(req, perModel).nano).toBe(66_000_000);
  });

  it('reports no unpriced web search for a response that is unpriced itself', () => {
    const search = { webSearchRequests: 4 };
    expect(priceResponse(r('claude-mystery-9', { input: 10 }, search), noWebPrice)).toMatchObject({
      nano: null, unpricedKey: 'claude-mystery-9', unpricedWebSearch: 0,
    });
    expect(priceResponse(r('claude-opus-5-5', { input: 10 }, { ...search, speed: 'fast' }), noWebPrice)).toMatchObject({
      nano: null, unpricedKey: 'claude-opus-5-5 (fast)', unpricedWebSearch: 0,
    });
    expect(priceResponse(r('claude-opus-5-5', null, search), noWebPrice)).toMatchObject({
      nano: null, missingUsage: true, unpricedWebSearch: 0,
    });
  });
});
