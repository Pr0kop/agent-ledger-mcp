import { defineCase } from '../case.js';

// Eval prices for claude-opus-5-5 in USD per million tokens: input 4, output 20, cache_read 0.2,
// cache_write_5m 5, cache_write_1h 8. Sums below are tokens * price, in millionths of a USD.
export default defineCase({
  name: 'split-usage',
  fixture: {
    seed: 1301,
    sessions: [
      {
        id: 'split1',
        project: 'split-proj',
        main: [
          { human: 'string' },
          // One response written as three lines (thinking, text, tool call), each line carrying the same usage.
          {
            response: {
              model: 'claude-opus-5-5',
              usage: { input: 1000, output: 500, cache_read: 20000, cache_write_5m: 2000, cache_write_1h: 1000 },
              thinking: true,
              text: true,
              tools: [{ name: 'Read', input: 'a' }],
            },
          },
          { response: { model: 'claude-opus-5-5', usage: { input: 200, output: 100 } } },
        ],
      },
    ],
  },
  calls: [
    {
      tool: 'session_cost',
      args: { session_id: 'split1' },
      expect: {
        // first response counted once: 1000*4 + 500*20 + 20000*0.2 + 2000*5 + 1000*8 = 36000
        // second response: 200*4 + 100*20 = 2800
        // 36000 + 2800 = 38800 -> 0.0388
        cost_usd: 0.0388,
        tokens: {
          // 1000 + 200 = 1200
          input: 1200,
          // 500 + 100 = 600
          output: 600,
          // first response only
          cache_read: 20000,
          // first response only
          cache_write_5m: 2000,
          // first response only
          cache_write_1h: 1000,
        },
        cache: {
          // cache_read / (input + cache_read + cache_write_5m + cache_write_1h)
          // = 20000 / (1200 + 20000 + 2000 + 1000) = 20000 / 24200 = 0.82644... -> 0.8264
          hit_rate: 0.8264,
          // 2000*5 + 1000*8 = 10000 + 8000 = 18000 -> 0.018
          write_cost_usd: 0.018,
          // 18000 / 38800 = 0.46391... -> 0.4639
          write_cost_share: 0.4639,
        },
      },
    },
  ],
});
