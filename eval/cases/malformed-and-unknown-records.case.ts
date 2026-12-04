import { defineCase } from '../case.js';

// Eval price for claude-opus-5-5 input: 4 USD per million tokens. Sums below are tokens * price,
// in millionths of a USD.
export default defineCase({
  name: 'malformed-and-unknown-records',
  fixture: {
    seed: 1311,
    sessions: [
      {
        id: 'malfo1',
        project: 'malformed-proj',
        main: [
          { human: 'string' },
          { response: { model: 'claude-opus-5-5', usage: { input: 1000, output: 0 } } },
          { malformed: true },
          { unknown: 'attachment' },
          { unknown: 'api-request' },
          { unknown: 'file-history-snapshot' },
          { unknown: 'mode' },
          { malformed: true },
          { response: { model: 'claude-opus-5-5', usage: { input: 500, output: 0 } } },
          // the last line is cut off mid-record: a live file, not a malformed line
          { truncated: true },
        ],
      },
    ],
  },
  calls: [
    {
      tool: 'session_cost',
      args: { session_id: 'malfo1' },
      expect: {
        // 1000*4 + 500*4 = 4000 + 2000 = 6000 -> 0.006
        cost_usd: 0.006,
        // both responses priced; skipped lines do not make the cost incomplete
        cost_complete: true,
        // two malformed steps; the truncated last line and the extra record types are not counted
        warnings: ['2 malformed lines were skipped'],
      },
    },
  ],
});
