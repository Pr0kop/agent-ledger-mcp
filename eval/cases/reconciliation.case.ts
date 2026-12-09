import { expect } from 'vitest';
import { W } from '../../src/report/common.js';
import { defineCase } from '../case.js';
import { coverageFixture } from '../fixtures.js';

// Eval table, claude-opus-5-5 input: 4 USD per million tokens; sums in millionths of a USD. Reported cost 0.01
// (10000); coverage = computed / reported: partial below 0.9, mismatch above 1.01.
export default defineCase({
  name: 'reconciliation',
  fixture: coverageFixture,
  calls: [
    {
      tool: 'list_sessions',
      args: {},
      expect: {
        totals: { sessions: 5 },
        rows: expect.arrayContaining([
          // 2250*4 = 9000; 9000 / 10000 = 0.9 -> ok
          expect.objectContaining({ session_id: 'cov001', coverage_status: 'ok' }),
          // 2525*4 = 10100; 10100 / 10000 = 1.01 -> ok
          expect.objectContaining({ session_id: 'cov002', coverage_status: 'ok' }),
          // 2550*4 = 10200; 10200 / 10000 = 1.02 -> mismatch
          expect.objectContaining({ session_id: 'cov003', coverage_status: 'mismatch' }),
          // 2000*4 = 8000; 8000 / 10000 = 0.8 -> partial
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
          reported_usd: 0.01,
          // 10200 / 10000 = 1.02
          coverage: 1.02,
          status: 'mismatch',
        },
        warnings: expect.arrayContaining([W.mismatch(1.02)]),
      },
    },
  ],
});
