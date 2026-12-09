import { defineCase } from '../case.js';

// Eval table, claude-opus-5-5 input: 4 USD per million tokens; sums in millionths of a USD.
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
          // cut off mid-record: a live file, not a malformed line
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
        // 1000*4 + 500*4 = 6000 -> 0.006
        cost_usd: 0.006,
        cost_complete: true,
        warnings: ['2 malformed lines were skipped'],
      },
    },
  ],
});
