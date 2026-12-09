import type { Step, ToolSpec } from '../generator.js';
import { defineCase } from '../case.js';

const call = (tool: ToolSpec): Step => ({
  response: { model: 'claude-opus-5-5', usage: { input: 100, output: 50 }, tools: [tool] },
});

// Rules claim calls in order R1, R3, R2, each call once. Every call also repeats an error inside the
// window, so R2 finds nothing left to claim.
export default defineCase({
  name: 'loops-precedence',
  fixture: {
    seed: 1309,
    sessions: [
      {
        id: 'prec01',
        project: 'prec-proj',
        main: [
          { human: 'string' },
          call({ name: 'Bash', input: 'x', error: 'E' }),
          call({ name: 'Bash', input: 'x', error: 'E' }),
          call({ name: 'Bash', input: 'x', error: 'E' }),
          call({ name: 'Bash', input: 'x', error: 'E' }),
          call({ name: 'Bash', input: 'y1', error: 'F' }),
          call({ name: 'Bash', input: 'y2', error: 'F' }),
          call({ name: 'Bash', input: 'y3', error: 'F' }),
          call({ name: 'Bash', input: 'y4', error: 'F' }),
        ],
      },
    ],
  },
  calls: [
    {
      tool: 'detect_loops',
      args: { session_id: 'prec01' },
      expect: {
        findings: [
          // 0..3 share one fingerprint (input x)
          { rule: 'R1', tool: 'Bash', count: 4, first: 0, last: 3 },
          // 4..7 have distinct inputs and fail in a row
          { rule: 'R3', tool: 'Bash', count: 4, first: 4, last: 7 },
        ],
        findings_total: 2,
      },
    },
  ],
});
