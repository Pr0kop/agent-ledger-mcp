import { expect } from 'vitest';
import { defineCase } from '../case.js';

// Eval table, claude-opus-5-5, USD per million tokens: input 4, output 20; claude-mystery-9 has no price.
// Sums in millionths of a USD.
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
          // Claude Code's placeholder response: skipped, whatever its usage says.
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
        // opus only: 1000*4 + 100*20 = 6000 -> 0.006
        cost_usd: 0.006,
        cost_complete: false,
        unpriced_models: ['claude-mystery-9'],
        tokens: {
          // 1000 (mystery) + 1000 (opus) = 2000
          input: 2000,
          // 1000 (mystery) + 100 (opus) = 1100
          output: 1100,
        },
        models: expect.arrayContaining([
          expect.objectContaining({ model: 'claude-mystery-9', responses: 1, unpriced_responses: 1, cost_usd: null }),
          expect.objectContaining({ model: 'claude-opus-5-5', responses: 1, cost_usd: 0.006 }),
        ]),
      },
      absent: ['<synthetic>'],
    },
  ],
});
