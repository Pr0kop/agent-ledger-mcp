import { expect } from 'vitest';
import { W } from '../../src/report/common.js';
import { defineCase } from '../case.js';
import { branchesFixture } from '../fixtures.js';

// Eval prices for claude-opus-5-5 in USD per million tokens: input 4, output 20. Sums below are
// tokens * price, in millionths of a USD. Sessions P = aaaaa1, Q = bbbbb2, R = ccccc3:
//   P r1 main   {1000,0}  1000*4 = 4000
//   P r2 feat-x {2000,0}  2000*4 = 8000 (id msg_shared_0001)
//   P r3 feat-x {0,100}   100*20 = 2000
//   Q r4 feat-x {2000,0}  same id as P r2; P starts earlier and owns it, so Q skips it
//   Q r5 feat-x {500,0}   500*4 = 2000
//   R r6 main   {250,0}   250*4 = 1000
export default defineCase({
  name: 'branches-and-resume',
  fixture: branchesFixture,
  calls: [
    {
      tool: 'list_sessions',
      args: {},
      expect: {
        // P 4000 + 8000 + 2000, Q 2000, R 1000: 14000 + 2000 + 1000 = 17000 -> 0.017
        totals: { sessions: 3, cost_usd: 0.017 },
      },
    },
    {
      tool: 'list_sessions',
      args: { branch: 'feat-x' },
      expect: {
        // P and Q have feat-x responses, R has none; P r2 + P r3 + Q r5 = 8000 + 2000 + 2000 = 12000 -> 0.012
        totals: { sessions: 2, cost_usd: 0.012 },
        rows: expect.arrayContaining([
          // P on feat-x: 8000 + 2000 = 10000 -> 0.01
          expect.objectContaining({ session_id: 'aaaaa1', branch_cost_usd: 0.01 }),
        ]),
      },
    },
    {
      tool: 'session_cost',
      args: { session_id: 'bbbbb2' },
      expect: {
        // Q r5 only: 2000 -> 0.002
        cost_usd: 0.002,
        // Q r4 is owned by P
        shared_responses: 1,
        warnings: expect.arrayContaining([W.shared(1)]),
      },
    },
  ],
});
