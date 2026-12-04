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
