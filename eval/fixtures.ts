import type { FixtureSpec, SessionSpec, Step, ToolSpec } from './generator.js';

const USAGE = { input: 100, output: 50 };
const step = (model: string, tools: ToolSpec[], usage: typeof USAGE | null = USAGE): Step => ({
  response: { model, usage, tools },
});
const opus = (tools: ToolSpec[]): Step => step('claude-opus-5-5', tools);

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

const opusUse = (input: number, output: number, extra: { branch?: string; id?: string } = {}): Step => ({
  response: { model: 'claude-opus-5-5', usage: { input, output }, tools: [], ...extra },
});

export const branchesFixture: FixtureSpec = {
  seed: 803,
  sessions: [
    {
      id: 'aaaaa1',
      project: 'alpha',
      start: '2026-11-01T10:00:00.000Z',
      main: [
        opusUse(1000, 0, { branch: 'main' }),
        opusUse(2000, 0, { branch: 'feat-x', id: 'msg_shared_0001' }),
        opusUse(0, 100, { branch: 'feat-x' }),
      ],
    },
    {
      id: 'bbbbb2',
      project: 'alpha',
      start: '2026-11-02T10:00:00.000Z',
      main: [opusUse(2000, 0, { branch: 'feat-x', id: 'msg_shared_0001' }), opusUse(500, 0, { branch: 'feat-x' })],
    },
    {
      id: 'ccccc3',
      project: 'beta',
      start: '2026-11-03T10:00:00.000Z',
      main: [opusUse(250, 0, { branch: 'main' })],
    },
  ],
};

const covSession = (id: string, input: number, start: string, reported: boolean): SessionSpec => ({
  id,
  project: 'cov',
  start,
  ...(reported ? { costState: { totalCostUSD: 0.01 } } : {}),
  main: [opusUse(input, 0, { branch: 'main' })],
});

export const coverageFixture: FixtureSpec = {
  seed: 804,
  sessions: [
    covSession('cov001', 2250, '2026-11-01T10:00:00.000Z', true),
    covSession('cov002', 2525, '2026-11-01T11:00:00.000Z', true),
    covSession('cov003', 2550, '2026-11-01T12:00:00.000Z', true),
    covSession('cov004', 2000, '2026-11-01T13:00:00.000Z', true),
    covSession('cov005', 2500, '2026-11-01T14:00:00.000Z', false),
  ],
};

const cmpSession = (id: string, input: number, start: string): SessionSpec => ({
  id,
  project: 'cmp',
  start,
  main: [opusUse(input, 0, { branch: 'main' })],
});

export const compareFixture: FixtureSpec = {
  seed: 805,
  sessions: [
    cmpSession('sess01', 2500, '2026-11-01T10:00:00.000Z'),
    cmpSession('sess02', 7500, '2026-11-01T11:00:00.000Z'),
    cmpSession('sess03', 1250, '2026-11-01T12:00:00.000Z'),
    cmpSession('sess04', 1750, '2026-11-01T13:00:00.000Z'),
  ],
};
