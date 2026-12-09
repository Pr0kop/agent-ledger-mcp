import { expect } from 'vitest';
import { defineCase } from '../case.js';

// Eval table, USD per million tokens: claude-opus-5-5 fast input 24, output 120; claude-haiku-5-5 (unverified)
// input 0.1, output 0.5, above 100000 prompt tokens input 0.5, output 2.5, no cache prices; claude-sonnet-5-5
// no fast price. Sums in millionths of a USD.
export default defineCase({
  name: 'fast-and-tiers',
  fixture: {
    seed: 1303,
    sessions: [
      {
        id: 'fastt1',
        project: 'tiers-proj',
        main: [
          { human: 'string' },
          { response: { model: 'claude-opus-5-5', usage: { input: 1000, output: 100 }, speed: 'fast' } },
          { response: { model: 'claude-haiku-5-5', usage: { input: 50000, output: 1000 } } },
          { response: { model: 'claude-haiku-5-5', usage: { input: 150000, output: 1000 } } },
          { response: { model: 'claude-haiku-5-5', usage: { input: 1000, output: 10, cache_read: 5000 } } },
          { response: { model: 'claude-sonnet-5-5', usage: { input: 100, output: 0 }, speed: 'fast' } },
        ],
      },
    ],
  },
  calls: [
    {
      tool: 'session_cost',
      args: { session_id: 'fastt1' },
      expect: {
        // opus fast: 1000*24 + 100*120 = 36000
        // haiku, prompt 50000 (base): 50000*0.1 + 1000*0.5 = 5500
        // haiku, prompt 150000 (tier): 150000*0.5 + 1000*2.5 = 77500
        // haiku with cache_read and sonnet fast: unpriced
        // 36000 + 5500 + 77500 = 119000 -> 0.119
        cost_usd: 0.119,
        cost_complete: false,
        // a fast response without a fast price is keyed '<model> (fast)'
        unpriced_models: ['claude-haiku-5-5', 'claude-sonnet-5-5 (fast)'],
        warnings: expect.arrayContaining(['prices for claude-haiku-5-5 are unverified']),
      },
    },
  ],
});
