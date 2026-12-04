import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loopsFixture } from '../eval/fixtures.js';
import { writeFixture, type FixtureSpec, type Step } from '../eval/generator.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { createMemoryStore, loadLedger, type Session } from '../src/ledger.js';
import { createMemoryLogger } from '../src/log.js';
import { claudeCodeAdapter } from '../src/parser/claude-code.js';
import { buildDetectLoops, DetectLoopsSchema } from '../src/report/detect-loops.js';
import { loadTable } from './helpers.js';

const table = loadTable('pricing.json');
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function loadSession(spec: FixtureSpec): Promise<Session> {
  const root = mkdtempSync(join(tmpdir(), 'agent-ledger-detect-'));
  roots.push(root);
  const fixture = await writeFixture(root, spec);
  const ledger = await loadLedger({
    claudeDir: fixture.claudeDir,
    fp: createFingerprinter(Buffer.alloc(32, 1)),
    adapter: claudeCodeAdapter,
    store: createMemoryStore(),
    logger: createMemoryLogger(),
  });
  const s = ledger.sessions[0];
  if (s === undefined) throw new Error('no session');
  return s;
}
const P = { minRepeats: 3, window: 15, includeSubagents: true };
const readStep = (model: string, usage: { input: number; output: number } | null): Step => ({
  response: { model, usage, tools: [{ name: 'Read', input: 'a' }] },
});

describe('buildDetectLoops', () => {
  it('reports the three rules with exact positions and wasted cost', async () => {
    const res = buildDetectLoops(await loadSession(loopsFixture), P, table, null);
    expect(res.findings).toMatchObject([
      { rule: 'R1', tool: 'Read', count: 4, first: 0, last: 3, transcript: 'main', wasted_usd: 0.0042 },
      { rule: 'R3', tool: 'Bash', fingerprint: null, count: 4, first: 4, last: 7, transcript: 'main', wasted_usd: 0.0035 },
      { rule: 'R2', tool: 'Grep', count: 3, first: 8, last: 12, transcript: 'main', wasted_usd: 0.0028 },
    ]);
    expect(res).toMatchObject({
      session_id: 'loops1',
      resolved: null,
      findings_total: 3,
      wasted_usd_total: 0.0105,
      calls_analysed: 13,
      cost_complete: true,
      unpriced_models: [],
      next_cursor: null,
      truncated_by_size: false,
    });
    expect(res.findings[0]?.fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(() => DetectLoopsSchema.parse(res)).not.toThrow();
  });

  it('reports the unpriced model of a call inside a finding', async () => {
    const usage = { input: 100, output: 50 };
    const s = await loadSession({
      seed: 811,
      sessions: [{ id: 'unpr01', main: [readStep('claude-opus-5-5', usage), readStep('claude-mystery-9', usage), readStep('claude-mystery-9', usage)] }],
    });
    const res = buildDetectLoops(s, P, table, null);
    expect(res.findings_total).toBe(1);
    expect(res.unpriced_models).toEqual(['claude-mystery-9']);
    expect(res.cost_complete).toBe(false);
  });

  it('a response without usage inside a finding makes cost_complete false without a key', async () => {
    const usage = { input: 100, output: 50 };
    const s = await loadSession({
      seed: 812,
      sessions: [{ id: 'nous01', main: [readStep('claude-opus-5-5', usage), readStep('claude-opus-5-5', null), readStep('claude-opus-5-5', usage)] }],
    });
    const res = buildDetectLoops(s, P, table, null);
    expect(res.findings_total).toBe(1);
    expect(res.unpriced_models).toEqual([]);
    expect(res.cost_complete).toBe(false);
  });

  it('computes wasted_usd_total from nano, not from rounded findings', async () => {
    const trio = (input: string): Step => ({
      response: {
        model: 'claude-opus-5-5',
        usage: { input: 100, output: 50 },
        tools: [{ name: 'Read', input }, { name: 'Read', input }, { name: 'Read', input }],
      },
    });
    const s = await loadSession({ seed: 813, sessions: [{ id: 'nano01', main: [trio('a'), trio('b')] }] });
    const res = buildDetectLoops(s, P, table, null);
    expect(res.findings.map((f) => f.wasted_usd)).toEqual([0.000933, 0.000933]);
    expect(res.wasted_usd_total).toBe(0.001867);
  });
});
