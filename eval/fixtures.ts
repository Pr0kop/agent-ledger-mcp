import type { FixtureSpec, Step, ToolSpec } from './generator.js';

const USAGE = { input: 100, output: 50 };
const step = (model: string, tools: ToolSpec[], usage: typeof USAGE | null = USAGE): Step => ({
  response: { model, usage, tools },
});
const opus = (tools: ToolSpec[]): Step => step('claude-opus-5-5', tools);

/** Three loop rules in one main transcript: 4 x Read, a failing Bash run, a repeated Grep error. */
export const loopsFixture: FixtureSpec = {
  seed: 801,
  sessions: [
    {
      id: 'loops1',
      project: 'loops-proj',
      main: [
        opus([{ name: 'Read', input: 'a' }]),
        opus([{ name: 'Read', input: 'a' }]),
        opus([{ name: 'Read', input: 'a' }]),
        opus([{ name: 'Read', input: 'a' }]),
        opus([
          { name: 'Bash', input: 'b1', error: 'e1' },
          { name: 'Bash', input: 'b2', error: 'e2' },
        ]),
        opus([{ name: 'Bash', input: 'b3', error: 'e3' }]),
        opus([{ name: 'Bash', input: 'b4', error: 'e4' }]),
        opus([{ name: 'Grep', input: 'c1', error: 'E' }]),
        opus([{ name: 'Edit', input: 'd1' }]),
        opus([{ name: 'Grep', input: 'c2', error: 'E' }]),
        opus([{ name: 'Edit', input: 'd2' }]),
        opus([{ name: 'Grep', input: 'c3', error: 'E' }]),
      ],
    },
  ],
};

/** One main transcript and two subagents: cost split, cache writes, a tool error, a compaction. */
export const subagentsFixture: FixtureSpec = {
  seed: 802,
  sessions: [
    {
      id: 'subag1',
      project: 'subag-proj',
      costState: { totalCostUSD: 0.047 },
      main: [
        { human: 'string' },
        { response: { model: 'claude-opus-5-5', usage: { input: 1000, output: 200 }, tools: [{ name: 'Task' }] } },
        { turnDuration: 60000 },
        { compact: true },
        { response: { model: 'claude-opus-5-5', usage: { input: 500, output: 100, cache_read: 10000 }, tools: [{ name: 'Read', input: 'x' }] } },
        { response: { model: '<synthetic>', usage: { input: 0, output: 0 } } },
        { turnDuration: 30000 },
      ],
      subagents: [
        {
          id: 'explore01',
          agentType: 'Explore',
          model: 'claude-sonnet-5-5',
          spawnDepth: 1,
          steps: [
            { response: { model: 'claude-sonnet-5-5', usage: { input: 2000, output: 400, cache_write_5m: 4000 }, tools: [{ name: 'Grep', input: 'g' }] } },
          ],
        },
        {
          id: 'gp02',
          agentType: 'general-purpose',
          model: 'claude-opus-5-5',
          spawnDepth: 2,
          steps: [
            {
              response: {
                model: 'claude-opus-5-5',
                usage: { input: 1000, output: 100, cache_write_1h: 1000 },
                tools: [{ name: 'Read', input: 'x', error: 'nf' }],
              },
            },
          ],
        },
      ],
    },
  ],
};
