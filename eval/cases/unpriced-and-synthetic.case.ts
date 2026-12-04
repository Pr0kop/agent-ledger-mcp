import { expect } from 'vitest';
import { defineCase } from '../case.js';

// Eval prices for claude-opus-5-5 in USD per million tokens: input 4, output 20. claude-mystery-9 is
// not in the table. Sums below are tokens * price, in millionths of a USD.
export default defineCase({
  name: 'unpriced-and-synthetic',
  fixture: {
    seed: 1302,
    sessions: [
      {
        id: 'unprc1',
        project: 'unpriced-proj',
        main: [
          { human: 'string' },
          // Claude Code's own placeholder response: skipped entirely, whatever its usage says.
          { response: { model: '<synthetic>', usage: { input: 500, output: 500 } } },
          { response: { model: 'claude-mystery-9', usage: { input: 1000, output: 1000 } } },
          { response: { model: 'claude-opus-5-5', usage: { input: 1000, output: 100 } } },
        ],
      },
    ],
  },
  calls: [
    {
      tool: 'session_cost',
      args: { session_id: 'unprc1' },
      expect: {
        // claude-mystery-9 has no price and adds nothing; opus: 1000*4 + 100*20 = 6000 -> 0.006
        cost_usd: 0.006,
        // one response is unpriced
        cost_complete: false,
        unpriced_models: ['claude-mystery-9'],
        tokens: {
          // <synthetic> skipped: 1000 (mystery) + 1000 (opus) = 2000
          input: 2000,
          // <synthetic> skipped: 1000 (mystery) + 100 (opus) = 1100
          output: 1100,
        },
        models: expect.arrayContaining([
          // its only response is unpriced, so its cost is null
          expect.objectContaining({ model: 'claude-mystery-9', responses: 1, unpriced_responses: 1, cost_usd: null }),
          // 6000 -> 0.006
          expect.objectContaining({ model: 'claude-opus-5-5', responses: 1, cost_usd: 0.006 }),
        ]),
      },
      absent: ['<synthetic>'],
    },
  ],
});
