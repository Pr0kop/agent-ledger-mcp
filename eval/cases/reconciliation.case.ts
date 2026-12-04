import { expect } from 'vitest';
import { W } from '../../src/report/common.js';
import { defineCase } from '../case.js';
import { coverageFixture } from '../fixtures.js';

// Eval price for claude-opus-5-5 input: 4 USD per million tokens. Each session has one response;
// sums below are tokens * price, in millionths of a USD. Four sessions report totalCostUSD 0.01
// (10000); coverage = computed / reported; status partial below 0.9, mismatch above 1.01.
export default defineCase({
  name: 'reconciliation',
  fixture: coverageFixture,
  calls: [
    {
      tool: 'list_sessions',
      args: {},
      expect: {
        // five sessions in the fixture
        totals: { sessions: 5 },
        rows: expect.arrayContaining([
          // 2250*4 = 9000; 9000 / 10000 = 0.9, not below 0.9 -> ok
          expect.objectContaining({ session_id: 'cov001', coverage_status: 'ok' }),
          // 2525*4 = 10100; 10100 / 10000 = 1.01, not above 1.01 -> ok
          expect.objectContaining({ session_id: 'cov002', coverage_status: 'ok' }),
          // 2550*4 = 10200; 10200 / 10000 = 1.02, above 1.01 -> mismatch
          expect.objectContaining({ session_id: 'cov003', coverage_status: 'mismatch' }),
          // 2000*4 = 8000; 8000 / 10000 = 0.8, below 0.9 -> partial
          expect.objectContaining({ session_id: 'cov004', coverage_status: 'partial' }),
          // no cost-state record -> none
          expect.objectContaining({ session_id: 'cov005', coverage_status: 'none' }),
        ]),
      },
    },
    {
      tool: 'session_cost',
      args: { session_id: 'cov003' },
      expect: {
        reconciliation: {
          // 2550*4 = 10200 -> 0.0102
          computed_usd: 0.0102,
          // totalCostUSD of the cost-state record
          reported_usd: 0.01,
          // 10200 / 10000 = 1.02
          coverage: 1.02,
          // 1.02 > 1.01
          status: 'mismatch',
        },
        // coverage 1.02, as above
        warnings: expect.arrayContaining([W.mismatch(1.02)]),
      },
    },
  ],
});
