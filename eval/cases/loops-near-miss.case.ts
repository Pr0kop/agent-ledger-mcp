import type { Step, ToolSpec } from '../generator.js';
import { defineCase } from '../case.js';

const call = (tool: ToolSpec): Step => ({
  response: { model: 'claude-opus-5-5', usage: { input: 100, output: 50 }, tools: [tool] },
});
// A Bash call without an input key gets its own input, so no two of them share a fingerprint.
const bashRun = (n: number): Step[] => Array.from({ length: n }, () => call({ name: 'Bash' }));

// Defaults: min_repeats 3, window 15 calls; R3 needs 4 contiguous failing calls of one tool.
export default defineCase({
  name: 'loops-near-miss',
  fixture: {
    seed: 1308,
    sessions: [
      {
        id: 'nearm1',
        project: 'near-proj',
        main: [
          { human: 'string' },
          // Read(a) at positions 0, 20 and 40: each gap of 20 is outside the window of 15
          call({ name: 'Read', input: 'a' }),
          ...bashRun(19),
          call({ name: 'Read', input: 'a' }),
          ...bashRun(19),
          call({ name: 'Read', input: 'a' }),
          // Glob(g) at 41 and 42: two occurrences, below min_repeats 3
          call({ name: 'Glob', input: 'g' }),
          call({ name: 'Glob', input: 'g' }),
          // failing Bash at 43, 44, 45 with distinct inputs and errors: a run of 3, below 4
          call({ name: 'Bash', input: 'f1', error: 'e1' }),
          call({ name: 'Bash', input: 'f2', error: 'e2' }),
          call({ name: 'Bash', input: 'f3', error: 'e3' }),
        ],
        subagents: [
          {
            id: 'near01',
            agentType: 'Explore',
            model: 'claude-opus-5-5',
            // Read(a) twice: with the main Reads it would be a loop, but each transcript is analysed alone
            steps: [call({ name: 'Read', input: 'a' }), call({ name: 'Read', input: 'a' })],
          },
        ],
      },
    ],
  },
  calls: [
    {
      tool: 'detect_loops',
      args: { session_id: 'nearm1' },
      expect: {
        findings: [],
        findings_total: 0,
        wasted_usd_total: 0,
        // main 1 + 19 + 1 + 19 + 1 + 2 + 3 = 46, subagent 2: 46 + 2 = 48
        calls_analysed: 48,
      },
    },
  ],
});
