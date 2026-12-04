import { CAVEAT } from '../../src/report/compare.js';
import { defineCase } from '../case.js';
import { compareFixture } from '../fixtures.js';

// Eval price for claude-opus-5-5 input: 4 USD per million tokens. One response per session; sums
// below are tokens * price, in millionths of a USD:
//   A: sess01 2500*4 = 10000 (0.01), sess02 7500*4 = 30000 (0.03)
//   B: sess03 1250*4 = 5000 (0.005), sess04 1750*4 = 7000 (0.007)
// The median of two values is their mean.
export default defineCase({
  name: 'compare',
  fixture: compareFixture,
  calls: [
    {
      tool: 'compare_sessions',
      args: { a_session_ids: ['sess01', 'sess02'], b_session_ids: ['sess03', 'sess04'] },
      expect: {
        a: {
          cost_usd: {
            // (0.01 + 0.03) / 2 = 0.02
            mean: 0.02,
            // (0.01 + 0.03) / 2 = 0.02
            median: 0.02,
            // sess01
            min: 0.01,
            // sess02
            max: 0.03,
          },
        },
        b: {
          cost_usd: {
            // (0.005 + 0.007) / 2 = 0.006
            mean: 0.006,
            // (0.005 + 0.007) / 2 = 0.006
            median: 0.006,
            // sess03
            min: 0.005,
            // sess04
            max: 0.007,
          },
        },
        delta: {
          cost_usd: {
            // B minus A: 0.006 - 0.02 = -0.014
            mean_abs: -0.014,
            // 0.006 - 0.02 = -0.014
            median_abs: -0.014,
            // -0.014 / 0.02 = -0.7
            mean_pct: -0.7,
          },
        },
        // two sessions per side, fewer than 3
        caveat: CAVEAT,
      },
    },
    {
      tool: 'compare_sessions',
      args: { a_session_ids: ['sess01'], b_session_ids: ['sess01'] },
      expectError: 'Session sess01 is in both a_session_ids and b_session_ids: each session can be on one side only.',
    },
  ],
});
