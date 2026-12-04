import { expect } from 'vitest';
import { defineCase } from '../case.js';
import { loopsFixture } from '../fixtures.js';

// Every response is claude-opus-5-5 {100,50}: 100*4 + 50*20 = 1400 millionths of a USD (0.0014);
// a response with two calls gives each call half, 700. Call positions:
//   0-3 Read(a) | 4,5 Bash(b1,e1), Bash(b2,e2) (one response) | 6 Bash(b3,e3) | 7 Bash(b4,e4)
//   | 8 Grep(c1,E) | 9 Edit(d1) | 10 Grep(c2,E) | 11 Edit(d2) | 12 Grep(c3,E)
// Wasted cost is the cost share of every call of a finding after its first.
export default defineCase({
  name: 'loops',
  fixture: loopsFixture,
  calls: [
    {
      tool: 'detect_loops',
      args: { session_id: 'loops1' },
      expect: {
        findings: [
          // R1: one fingerprint at 0,1,2,3; wasted 3 * 1400 = 4200 -> 0.0042
          {
            rule: 'R1',
            tool: 'Read',
            fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/) as unknown,
            count: 4,
            first: 0,
            last: 3,
            transcript: 'main',
            wasted_usd: 0.0042,
          },
          // R3: four contiguous failing Bash calls with distinct inputs and errors at 4..7;
          // wasted 700 (pos 5) + 1400 (pos 6) + 1400 (pos 7) = 3500 -> 0.0035
          { rule: 'R3', tool: 'Bash', fingerprint: null, count: 4, first: 4, last: 7, transcript: 'main', wasted_usd: 0.0035 },
          // R2: error E at 8, 10, 12 inside a window of 15; wasted 2 * 1400 = 2800 -> 0.0028
          { rule: 'R2', tool: 'Grep', count: 3, first: 8, last: 12, transcript: 'main', wasted_usd: 0.0028 },
        ],
        // three findings
        findings_total: 3,
        // 4200 + 3500 + 2800 = 10500 -> 0.0105
        wasted_usd_total: 0.0105,
        // 4 Read + 4 Bash + 3 Grep + 2 Edit = 13
        calls_analysed: 13,
        cost_complete: true,
        unpriced_models: [],
        next_cursor: null,
      },
    },
  ],
});
