import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFixture, type FixtureResult, type FixtureSpec, type Step } from '../eval/generator.js';
import { createFingerprinter } from '../src/fingerprint.js';
import { claudeCodeAdapter, MISSING_FIELD_KEYS, PARSER_VERSION, USAGE_KEYS } from '../src/parser/claude-code.js';
import type { FileSummary } from '../src/types.js';

const fp = createFingerprinter(Buffer.alloc(32, 1));
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-parser-'));
  roots.push(dir);
  return dir;
}

interface Parsed {
  summary: FileSummary;
  fixture: FixtureResult;
}
async function parseSteps(main: Step[], extra: Partial<FixtureSpec['sessions'][0]> = {}): Promise<Parsed> {
  const fixture = await writeFixture(tmp(), { seed: 11, sessions: [{ main, ...extra }] });
  const summary = await claudeCodeAdapter.parseFile(fixture.sessions[0]!.mainPath, fp);
  return { summary, fixture };
}
function parseText(text: string): Promise<FileSummary> {
  const path = join(tmp(), 'raw.jsonl');
  writeFileSync(path, text);
  return claudeCodeAdapter.parseFile(path, fp);
}
const usage = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
};
function assistantLine(over: Record<string, unknown> = {}, message: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-01T10:00:00.000Z',
    message: { id: 'msg_1', model: 'claude-opus-5-5', content: [], usage, ...message },
    ...over,
  });
}
const lines = (...l: string[]): string => `${l.join('\n')}\n`;
const resp = (extra: Record<string, unknown> = {}): Step => ({ response: { model: 'claude-opus-5-5', ...extra } });

describe('claude code parser', () => {
  it('exposes the adapter identity and key lists', () => {
    expect(claudeCodeAdapter.name).toBe('claude-code');
    expect(claudeCodeAdapter.version).toBe(PARSER_VERSION);
    expect(USAGE_KEYS).toContain('server_tool_use');
    expect(USAGE_KEYS).toEqual(expect.arrayContaining(['iterations', 'inference_geo']));
    expect(MISSING_FIELD_KEYS).toHaveLength(16);
  });

  it('deduplicates usage by message.id within a file', async () => {
    const { summary } = await parseSteps([
      resp({
        thinking: true,
        text: true,
        tools: [{ name: 'Read' }, { name: 'Bash' }],
        usage: { input: 100, output: 50, cache_read: 7, cache_write_5m: 3, cache_write_1h: 4, web_search: 2 },
      }),
    ]);
    expect(summary.responses).toHaveLength(1);
    const r = summary.responses[0]!;
    expect(r.usage).toEqual({ input: 100, output: 50, cache_read: 7, cache_write_5m: 3, cache_write_1h: 4 });
    expect(r.webSearchRequests).toBe(2);
    expect(r.toolCalls.map((c) => c.name)).toEqual(['Read', 'Bash']);
    expect(r.isSidechain).toBe(false);
    expect(summary.stats.usageMismatch).toBe(0);
  });

  it('orders tool calls by apiBlockIndex, then line order', async () => {
    const tool = (id: string, name: string): unknown[] => [{ type: 'tool_use', id, name, input: {} }];
    const summary = await parseText(
      lines(
        assistantLine({ apiBlockIndex: 2 }, { content: tool('t2', 'Third') }),
        assistantLine({ apiBlockIndex: 0 }, { content: tool('t0', 'First') }),
        assistantLine({ apiBlockIndex: 1 }, { content: tool('t1', 'Second') }),
      ),
    );
    expect(summary.responses[0]!.toolCalls.map((c) => c.name)).toEqual(['First', 'Second', 'Third']);
  });

  it('skips <synthetic> responses', async () => {
    const summary = await parseText(lines(assistantLine({}, { model: '<synthetic>' }), assistantLine({}, { id: 'msg_2' })));
    expect(summary.responses.map((r) => r.msgId)).toEqual(['msg_2']);
    expect(summary.stats.syntheticLines).toBe(1);
  });

  it('counts assistant lines without id or model as missing fields', async () => {
    const summary = await parseText(lines(assistantLine({}, { id: undefined }), assistantLine({}, { model: undefined })));
    expect(summary.responses).toEqual([]);
    expect(summary.stats.missingFields['assistant.message.id']).toBe(1);
    expect(summary.stats.missingFields['assistant.message.model']).toBe(1);
  });

  it('maps cache writes from the cache_creation split', async () => {
    const { summary } = await parseSteps([
      resp({ usage: { input: 1000, output: 500, cache_read: 20000, cache_write_5m: 2000, cache_write_1h: 1000 } }),
    ]);
    expect(summary.responses[0]!.usage).toEqual({
      input: 1000,
      output: 500,
      cache_read: 20000,
      cache_write_5m: 2000,
      cache_write_1h: 1000,
    });
  });

  it('treats cache_creation_input_tokens as 5 minute writes when the split is missing', async () => {
    const flat: Record<string, unknown> = { ...usage };
    delete flat.cache_creation;
    const summary = await parseText(lines(assistantLine({}, { usage: { ...flat, cache_creation_input_tokens: 1700 } })));
    expect(summary.responses[0]!.usage).toMatchObject({ cache_write_5m: 1700, cache_write_1h: 0 });
    expect(summary.stats.missingFields['usage.cache_creation.split']).toBeUndefined();
  });

  it('counts a cache_creation split that disagrees with the total', async () => {
    const summary = await parseText(
      lines(
        assistantLine(
          {},
          {
            usage: {
              ...usage,
              cache_creation_input_tokens: 1700,
              cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 500 },
            },
          },
        ),
      ),
    );
    expect(summary.responses[0]!.usage).toMatchObject({ cache_write_5m: 1200, cache_write_1h: 500 });
    expect(summary.stats.missingFields['usage.cache_creation.split']).toBe(1);
  });

  it('reduces 5 minute writes when the split exceeds the total', async () => {
    const summary = await parseText(
      lines(
        assistantLine(
          {},
          {
            usage: {
              ...usage,
              cache_creation_input_tokens: 1300,
              cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 500 },
            },
          },
        ),
      ),
    );
    expect(summary.responses[0]!.usage).toMatchObject({ cache_write_5m: 800, cache_write_1h: 500 });
    expect(summary.stats.missingFields['usage.cache_creation.split']).toBe(1);
  });

  it('counts missing token fields as 0 and unknown usage keys', async () => {
    const summary = await parseText(
      lines(
        assistantLine(
          {},
          {
            usage: {
              input_tokens: 4,
              speed: 'fast',
              brand_new: 'x',
              cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0, ephemeral_9h_input_tokens: 1 },
              server_tool_use: { web_search_requests: 3, web_fetch_requests: 0, mcp_requests: 1 },
            },
          },
        ),
      ),
    );
    const r = summary.responses[0]!;
    expect(r.usage).toEqual({ input: 4, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
    expect(r.speed).toBe('fast');
    expect(r.webSearchRequests).toBe(3);
    expect(summary.stats.missingFields).toMatchObject({
      'usage.output_tokens': 1,
      'usage.cache_read_input_tokens': 1,
      'usage.cache_creation_input_tokens': 1,
    });
    expect(summary.stats.unknownUsageKeys).toEqual({
      brand_new: 1,
      'cache_creation.ephemeral_9h_input_tokens': 1,
      'server_tool_use.mcp_requests': 1,
    });
  });

  it('counts a token or web search count above 1e9 as missing, so sums over responses stay exact', async () => {
    const summary = await parseText(
      lines(
        assistantLine(
          {},
          {
            usage: {
              ...usage,
              input_tokens: 1e9 + 1,
              output_tokens: 1e9,
              cache_read_input_tokens: 2 ** 52,
              cache_creation_input_tokens: 1e9 + 1,
              cache_creation: { ephemeral_5m_input_tokens: 1e9 + 1, ephemeral_1h_input_tokens: 0 },
              server_tool_use: { web_search_requests: 1e9 + 1 },
            },
          },
        ),
      ),
    );
    expect(summary.responses[0]!.usage).toEqual({ input: 0, output: 1e9, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
    expect(summary.responses[0]!.webSearchRequests).toBe(0);
    expect(summary.responses[0]!.usageGaps).toEqual(['usage_count_invalid']);
    expect(summary.stats.missingFields).toEqual({
      'usage.input_tokens': 1,
      'usage.cache_read_input_tokens': 1,
      'usage.cache_creation_input_tokens': 1,
      'usage.server_tool_use.web_search_requests': 1,
    });
  });

  it('knows output_tokens_details as a breakdown of output_tokens, and keeps fallback_credit unknown', async () => {
    const summary = await parseText(
      lines(
        assistantLine(
          {},
          { usage: { ...usage, output_tokens: 50, output_tokens_details: { thinking_tokens: 30 }, fallback_credit: 1 } },
        ),
      ),
    );
    // The 30 thinking tokens are part of the 50 output tokens, not added to them.
    expect(summary.responses[0]!.usage).toMatchObject({ input: 10, output: 50 });
    expect(summary.stats.unknownUsageKeys).toEqual({ fallback_credit: 1 });
    expect(USAGE_KEYS).toContain('output_tokens_details');
    expect(USAGE_KEYS).not.toContain('fallback_credit');
  });

  it('keeps the known prefix of a long dotted usage key and checks only its last part', async () => {
    const long = 'ephemeral_24h_input_tokens_and_some_more_text';
    const summary = await parseText(
      lines(
        assistantLine(
          {},
          {
            usage: {
              ...usage,
              cache_creation: { ...usage.cache_creation, ephemeral_24h_input_tokens: 0, [long]: 0 },
              server_tool_use: { web_search_requests: 0, 'bad key': 1 },
            },
          },
        ),
      ),
    );
    expect(summary.stats.unknownUsageKeys).toEqual({
      'cache_creation.ephemeral_24h_input_tokens': 1,
      'cache_creation.(other)': 1,
      'server_tool_use.(other)': 1,
    });
  });

  describe('usage gaps', () => {
    const tokensOf = (u: Record<string, unknown>) => ({
      input_tokens: u.input_tokens,
      output_tokens: u.output_tokens,
      cache_read_input_tokens: u.cache_read_input_tokens,
      cache_creation_input_tokens: u.cache_creation_input_tokens,
      cache_creation: u.cache_creation,
    });
    const real = { ...usage, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 0 } };
    const message = { type: 'message', ...tokensOf(real) };
    async function gapsOf(u: Record<string, unknown>): Promise<FileSummary> {
      return parseText(lines(assistantLine({}, { usage: u })));
    }

    it("today's shape (one message entry equal to the usage, geo global) has no gap", async () => {
      const summary = await gapsOf({ ...real, iterations: [message], inference_geo: 'global' });
      expect(summary.responses[0]!.usageGaps).toEqual([]);
      expect(summary.responses[0]!.usage).toEqual({ input: 10, output: 5, cache_read: 300, cache_write_5m: 40, cache_write_1h: 0 });
      expect(summary.stats.iterationTypes).toEqual({ message: 1 });
      expect(summary.stats.unknownUsageKeys).toEqual({});
      expect(summary.stats.missingFields).toEqual({});
    });

    it('has no gap without iterations or geo, or with an empty iterations list', async () => {
      expect((await gapsOf(real)).responses[0]!.usageGaps).toEqual([]);
      const empty = await gapsOf({ ...real, iterations: [], inference_geo: null });
      expect(empty.responses[0]!.usageGaps).toEqual([]);
      expect(empty.stats.iterationTypes).toEqual({});
    });

    it('flags more than one iteration and a type other than message', async () => {
      const compaction = { type: 'compaction', input_tokens: 150000, output_tokens: 3000 };
      const summary = await gapsOf({ ...real, iterations: [compaction, message] });
      expect(summary.responses[0]!.usageGaps).toEqual(['iterations_multi', 'iterations_other_type']);
      expect(summary.stats.iterationTypes).toEqual({ compaction: 1, message: 1 });
      expect(summary.responses[0]!.usage!.input).toBe(10);
    });

    it('flags two message iterations as multi only', async () => {
      const summary = await gapsOf({ ...real, iterations: [message, message] });
      expect(summary.responses[0]!.usageGaps).toEqual(['iterations_multi']);
      expect(summary.stats.iterationTypes).toEqual({ message: 2 });
    });

    it('flags a single entry of another type, and keeps entry type names safe', async () => {
      const odd = await gapsOf({ ...real, iterations: [{ ...message, type: 'x'.repeat(41) }] });
      expect(odd.responses[0]!.usageGaps).toEqual(['iterations_other_type']);
      expect(odd.stats.iterationTypes).toEqual({ '(other)': 1 });
      const untyped = await gapsOf({ ...real, iterations: [7] });
      expect(untyped.responses[0]!.usageGaps).toEqual(['iterations_other_type']);
      expect(untyped.stats.iterationTypes).toEqual({ '(none)': 1 });
    });

    it('flags a single message entry whose token counts differ from the usage', async () => {
      for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
        const summary = await gapsOf({ ...real, iterations: [{ ...message, [key]: 999 }] });
        expect(summary.responses[0]!.usageGaps).toEqual(['iterations_mismatch']);
      }
      // A field the entry leaves out is not compared.
      const partial: Record<string, unknown> = { ...message };
      delete partial.cache_creation_input_tokens;
      expect((await gapsOf({ ...real, iterations: [partial] })).responses[0]!.usageGaps).toEqual([]);
    });

    it('flags a usage count it rejects (not a whole number from 0 to 1e9), but not one that is absent or null', async () => {
      const rejected: Record<string, unknown>[] = [
        { ...real, input_tokens: 1.5 },
        { ...real, output_tokens: -1 },
        { ...real, cache_read_input_tokens: 1e9 + 1 },
        { ...real, cache_creation_input_tokens: '40' },
        { ...real, cache_creation: { ...real.cache_creation, ephemeral_1h_input_tokens: 2.5 } },
        { ...real, server_tool_use: { web_search_requests: -3 } },
      ];
      for (const u of rejected) {
        const summary = await gapsOf(u);
        expect(summary.responses[0]!.usageGaps, JSON.stringify(u)).toEqual(['usage_count_invalid']);
      }
      const absent: Record<string, unknown> = { ...real };
      delete absent.input_tokens;
      for (const u of [absent, { ...real, input_tokens: null }]) {
        const summary = await gapsOf(u);
        expect(summary.responses[0]!.usageGaps).toEqual([]);
        expect(summary.stats.missingFields['usage.input_tokens']).toBe(1);
      }
      // A count inside an iterations entry is only compared, never priced.
      expect((await gapsOf({ ...real, iterations: [{ ...message, input_tokens: 1.5 }] })).responses[0]!.usageGaps).toEqual([]);
    });

    it('flags an inference geo other than global', async () => {
      for (const geo of ['us', '', 'GLOBAL']) {
        expect((await gapsOf({ ...real, inference_geo: geo })).responses[0]!.usageGaps).toEqual(['geo_non_global']);
      }
      expect((await gapsOf({ ...real, inference_geo: 7 })).responses[0]!.usageGaps).toEqual([]);
    });

    it('flags tokens in an unknown ephemeral cache tier and folds them into 5 minute writes', async () => {
      const summary = await gapsOf({
        ...real,
        cache_creation_input_tokens: 100,
        cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 0, ephemeral_24h_input_tokens: 60 },
      });
      expect(summary.responses[0]!.usageGaps).toEqual(['cache_tier_unknown']);
      expect(summary.responses[0]!.usage).toMatchObject({ cache_write_5m: 100, cache_write_1h: 0 });
      expect(summary.stats.missingFields['usage.cache_creation.split']).toBe(1);
      const zero = await gapsOf({ ...real, cache_creation: { ...real.cache_creation, ephemeral_24h_input_tokens: 0, other_tokens: 5 } });
      expect(zero.responses[0]!.usageGaps).toEqual([]);
    });

    it('reads the gaps from the first line of a message only', async () => {
      const summary = await parseText(
        lines(assistantLine({}, { usage: real }), assistantLine({}, { usage: { ...real, inference_geo: 'us' } })),
      );
      expect(summary.responses[0]!.usageGaps).toEqual([]);
      expect(summary.stats.usageMismatch).toBe(1);
    });
  });

  it('counts token, web search and duration values that are not non-negative safe integers as missing', async () => {
    for (const bad of [1.5, -1, 1e300, '7', null]) {
      const summary = await parseText(
        lines(
          assistantLine(
            {},
            {
              usage: {
                input_tokens: bad,
                output_tokens: bad,
                cache_read_input_tokens: bad,
                cache_creation_input_tokens: bad,
                cache_creation: { ephemeral_5m_input_tokens: bad, ephemeral_1h_input_tokens: bad },
                server_tool_use: { web_search_requests: bad },
              },
            },
          ),
          JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: bad, timestamp: '2026-11-01T10:00:01.000Z' }),
          JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 2500, timestamp: '2026-11-01T10:00:02.000Z' }),
        ),
      );
      const r = summary.responses[0]!;
      expect(r.usage).toEqual({ input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
      expect(r.webSearchRequests).toBe(0);
      expect(summary.turnDurationsMs).toEqual([2500]);
      expect(summary.stats.missingFields).toEqual({
        'usage.input_tokens': 1,
        'usage.output_tokens': 1,
        'usage.cache_read_input_tokens': 1,
        'usage.cache_creation_input_tokens': 1,
        'usage.server_tool_use.web_search_requests': 1,
        'system.durationMs': 1,
      });
    }
  });

  it('does not count an absent web search field as missing', async () => {
    const summary = await parseText(lines(assistantLine({}, { usage: { ...usage, server_tool_use: { web_fetch_requests: 0 } } })));
    expect(summary.responses[0]!.webSearchRequests).toBe(0);
    expect(summary.stats.missingFields).toEqual({});
  });

  it('records null usage and counts the missing field', async () => {
    const { summary } = await parseSteps([resp({ usage: null })]);
    expect(summary.responses[0]!.usage).toBeNull();
    expect(summary.stats.missingFields['assistant.message.usage']).toBe(1);
  });

  it('records usage mismatches between lines of one message', async () => {
    const other = { ...usage, output_tokens: 99 };
    const summary = await parseText(
      lines(assistantLine(), assistantLine(), assistantLine({}, { usage: other }), assistantLine({}, { usage: undefined })),
    );
    expect(summary.responses).toHaveLength(1);
    expect(summary.responses[0]!.usage!.output).toBe(5);
    expect(summary.stats.usageMismatch).toBe(2);
  });

  it('counts a missing timestamp on an assistant record', async () => {
    const summary = await parseText(lines(assistantLine({ timestamp: undefined })));
    expect(summary.responses[0]!.ts).toBeNull();
    expect(summary.stats.missingFields['assistant.timestamp']).toBe(1);
  });

  it('counts a human turn and a compact boundary without a valid timestamp', async () => {
    const summary = await parseText(
      lines(
        JSON.stringify({ type: 'user', message: { content: 'hello' } }),
        JSON.stringify({ type: 'user', timestamp: 'later', message: { content: [{ type: 'text', text: 'x' }] } }),
        JSON.stringify({ type: 'user', isMeta: true, message: { content: 'meta' } }),
        JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
        JSON.stringify({ type: 'system', subtype: 'other' }),
      ),
    );
    expect(summary.humanTurns).toEqual([]);
    expect(summary.compactions).toEqual([]);
    expect(summary.stats.missingFields).toEqual({ 'user.timestamp': 2, 'system.timestamp': 1 });
  });

  it('accepts only ISO date-time timestamps and stores them in UTC ISO form', async () => {
    const at = (timestamp: string): string => JSON.stringify({ type: 'mode', timestamp });
    const summary = await parseText(lines(at('0000000000'), at('2026120112'), at('2026-11-01T12:00:00+02:00'), at('2026-11-01T11:00:00Z')));
    expect(summary.firstTs).toBe('2026-11-01T10:00:00.000Z');
    expect(summary.lastTs).toBe('2026-11-01T11:00:00.000Z');
    const human = await parseText(lines(JSON.stringify({ type: 'user', timestamp: '2026-11-01T10:00:00Z', message: { content: 'x' } })));
    expect(human.humanTurns).toEqual(['2026-11-01T10:00:00.000Z']);
    const digits = await parseText(lines(at('0000000000')));
    expect(digits.firstTs).toBeNull();
  });

  it('fingerprints identical inputs identically and different inputs differently', async () => {
    const { summary } = await parseSteps([
      resp({ tools: [{ name: 'Read', input: 'a' }] }),
      resp({ tools: [{ name: 'Read', input: 'a' }] }),
      resp({ tools: [{ name: 'Read', input: 'b' }] }),
      resp({ tools: [{ name: 'Bash', input: 'a' }] }),
    ]);
    const f = summary.responses.map((r) => r.toolCalls[0]!.fingerprint);
    expect(f[0]).toBe(f[1]);
    expect(f[2]).not.toBe(f[0]);
    expect(f[3]).not.toBe(f[0]);
    expect(f[0]).toMatch(/^[0-9a-f]{12}$/);
  });

  it('fingerprints errors after normalization', async () => {
    const { summary } = await parseSteps([
      resp({ tools: [{ name: 'Bash', error: 'e1' }, { name: 'Bash', error: 'e1' }] }),
      resp({ tools: [{ name: 'Bash', error: 'e1' }] }),
      resp({ tools: [{ name: 'Bash', error: 'e2' }] }),
      resp({ tools: [{ name: 'Bash' }] }),
    ]);
    const r = summary.toolResults;
    expect(r).toHaveLength(5);
    // list-form errors (2nd tool of a response) are read like string errors
    expect(r[0]!.errorFingerprint).toBe(r[1]!.errorFingerprint);
    expect(r[0]!.errorFingerprint).toBe(r[2]!.errorFingerprint);
    expect(r[3]!.errorFingerprint).not.toBe(r[0]!.errorFingerprint);
    expect(r[4]).toMatchObject({ isError: false, errorFingerprint: null });
    expect(r[0]!.isError).toBe(true);
  });

  it('counts a tool_result without tool_use_id as a missing field', async () => {
    const summary = await parseText(
      lines(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } })),
    );
    expect(summary.toolResults).toEqual([]);
    expect(summary.stats.missingFields['tool_result.tool_use_id']).toBe(1);
    expect(summary.humanTurns).toEqual([]);
  });

  it('counts human turns only for real prompts', async () => {
    const { summary } = await parseSteps([
      { human: 'string' },
      { human: 'list' },
      { meta: true },
      { compact: true },
      resp({ tools: [{ name: 'Read' }] }),
    ]);
    expect(summary.humanTurns).toEqual(['2026-11-01T10:00:00.000Z', '2026-11-01T10:00:01.000Z']);
  });

  it('collects turn durations, compactions and the last cost-state', async () => {
    const { summary } = await parseSteps([{ turnDuration: 1500 }, { compact: true }, { turnDuration: 2500 }], {
      costState: {
        totalCostUSD: 1.25,
        modelUsage: {
          'claude-opus-5-5': { inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 5, costUSD: 1.25 },
        },
      },
    });
    expect(summary.turnDurationsMs).toEqual([1500, 2500]);
    expect(summary.compactions).toEqual(['2026-11-01T10:00:01.000Z']);
    expect(summary.costState?.totalCostUSD).toBe(1.25);
    expect(summary.costState?.modelUsage['claude-opus-5-5']).toMatchObject({
      inputTokens: 10,
      outputTokens: 20,
      cacheCreationInputTokens: 5,
      costUSD: 1.25,
    });
  });

  it('lets the last cost-state win and counts an invalid one as missing', async () => {
    const entry = { inputTokens: 1, cacheCreationEphemeral5mInputTokens: 3 };
    const summary = await parseText(
      lines(
        JSON.stringify({ type: 'cost-state', totalCostUSD: 1, modelUsage: { a: entry } }),
        JSON.stringify({ type: 'cost-state', totalCostUSD: 2, modelUsage: { b: entry } }),
        JSON.stringify({ type: 'cost-state', totalCostUSD: 'x', modelUsage: {} }),
      ),
    );
    expect(summary.costState?.totalCostUSD).toBe(2);
    expect(summary.costState?.modelUsage.b).toMatchObject({
      cacheCreationEphemeral5mInputTokens: 3,
      cacheCreationEphemeral1hInputTokens: null,
    });
    expect(summary.stats.missingFields['cost-state.totalCostUSD']).toBe(1);
  });

  it('counts malformed lines and tolerates a truncated last line', async () => {
    const { summary } = await parseSteps(
      [resp(), { malformed: true }, resp(), { malformed: true }, resp(), { truncated: true }],
      { costState: { totalCostUSD: 0.5 } },
    );
    expect(summary.stats.malformed).toBe(2);
    expect(summary.stats.truncatedLast).toBe(true);
    expect(summary.responses).toHaveLength(3);
    expect(summary.costState?.totalCostUSD).toBe(0.5);
  });

  it('treats a terminated broken last line as malformed and a complete unterminated one as a record', async () => {
    const broken = await parseText('{"type":"mode"}\n{"type":\n');
    expect(broken.stats).toMatchObject({ lines: 2, malformed: 1, truncatedLast: false });
    const complete = await parseText('{"type":"mode"}\n{"type":"mode"}');
    expect(complete.stats).toMatchObject({ lines: 2, malformed: 0, truncatedLast: false });
    expect(complete.stats.recordTypes).toEqual({ mode: 2 });
    const array = await parseText('[1,2]\n');
    expect(array.stats.malformed).toBe(1);
  });

  it('skips empty lines without counting them', async () => {
    const summary = await parseText('\n\n{"type":"mode"}\n   \n');
    expect(summary.stats.lines).toBe(1);
  });

  it('counts unknown record types without failing', async () => {
    const { summary } = await parseSteps(
      [{ unknown: 'attachment' }, { unknown: 'api-request' }, { unknown: 'file-history-snapshot' }, { unknown: 'weird-new-type' }],
      { headRecords: false },
    );
    expect(summary.stats.recordTypes).toEqual({
      attachment: 1,
      'api-request': 1,
      'file-history-snapshot': 1,
      'weird-new-type': 1,
    });
    const withHead = await parseSteps([{ unknown: 'mode' }, { unknown: 'weird-new-type' }]);
    expect(withHead.summary.stats.recordTypes).toEqual({
      'last-prompt': 1,
      mode: 2,
      'permission-mode': 1,
      'weird-new-type': 1,
    });
  });

  it('counts records without a type and stores unsafe types as (other)', async () => {
    const summary = await parseText(lines('{"a":1}', '{"type":7}', JSON.stringify({ type: 'x'.repeat(41) }), '{"type":"line\\nbreak"}'));
    expect(summary.stats.recordTypes).toEqual({ '(none)': 2, '(other)': 2 });
  });

  it('keeps only the cwd basename, the first branch and the version', async () => {
    const { summary, fixture } = await parseSteps([{ human: 'string' }, resp({ cwd: '/elsewhere/other', branch: 'second' })]);
    const cwd = fixture.sessions[0]!.cwd;
    expect(summary.firstCwdBasename).toBe(basename(cwd));
    expect(summary.firstGitBranch).toMatch(/^feature\/cnrybranch/);
    expect(summary.version).toBe('2.1.318');
    const json = JSON.stringify(summary);
    expect(json).not.toContain(cwd);
    expect(json).not.toContain(dirname(cwd));
    expect(json).not.toContain('/elsewhere');
  });

  it('reads Windows cwd paths and unsafe versions', async () => {
    const summary = await parseText(
      lines(JSON.stringify({ type: 'mode', cwd: 'C:\\Users\\someone\\proj\\', version: 'bad version!' })),
    );
    expect(summary.firstCwdBasename).toBe('proj');
    expect(summary.version).toBe('(other)');
  });

  it('stores a project folder name with control, format or line separator characters as (other), like a branch', async () => {
    const unsafe = ['a\nb', 'a\u0085b', 'a\u200eb', 'a\u202eb', 'a\ufeffb', 'a\u2028b', 'a\u2029b', 'p'.repeat(201)];
    for (const name of unsafe) {
      const summary = await parseText(lines(JSON.stringify({ type: 'mode', cwd: `/work/${name}` })));
      expect(summary.firstCwdBasename, JSON.stringify(name)).toBe('(other)');
    }
    const safe = await parseText(lines(JSON.stringify({ type: 'mode', cwd: '/work/projekt zażółć-1' })));
    expect(safe.firstCwdBasename).toBe('projekt zażółć-1');
  });

  it('takes firstTs from the first timestamped record when headRecords is false', async () => {
    const { summary } = await parseSteps([{ human: 'string' }, resp(), { wait: 5000 }, resp()], { headRecords: false });
    expect(summary.firstTs).toBe('2026-11-01T10:00:00.000Z');
    expect(summary.lastTs).toBe('2026-11-01T10:00:08.000Z');
  });

  it('takes start, cwd and branch from the first records that carry them', async () => {
    const { summary } = await parseSteps([{ human: 'string' }, resp()]);
    expect(summary.firstTs).toBe('2026-11-01T10:00:00.000Z');
    expect(summary.firstCwdBasename).not.toBeNull();
    expect(summary.firstGitBranch).not.toBeNull();
    expect(summary.stats.recordTypes['last-prompt']).toBe(1);
  });

  it('keeps the latest timestamp even when records are out of order', async () => {
    const summary = await parseText(
      lines(
        JSON.stringify({ type: 'mode', timestamp: '2026-11-01T10:00:09.000Z' }),
        JSON.stringify({ type: 'mode', timestamp: '2026-11-01T10:00:01.000Z' }),
        JSON.stringify({ type: 'mode', timestamp: 'not a timestamp' }),
      ),
    );
    expect(summary.firstTs).toBe('2026-11-01T10:00:09.000Z');
    expect(summary.lastTs).toBe('2026-11-01T10:00:09.000Z');
  });

  it('keeps safe model ids and stores others as (other)', async () => {
    const entry = (n: number): Record<string, number> => ({ inputTokens: n, costUSD: n, cacheCreationEphemeral5mInputTokens: n });
    const summary = await parseText(
      lines(
        JSON.stringify({
          type: 'cost-state',
          totalCostUSD: 3,
          modelUsage: {
            'claude-sonnet-5-5 (fast)': entry(1),
            ['m'.repeat(80)]: entry(2),
            'line\nbreak': entry(4),
          },
        }),
        assistantLine({}, { model: 'bad\nmodel' }),
        assistantLine({}, { id: 'msg_2', model: '<weird>' }),
      ),
    );
    expect(Object.keys(summary.costState!.modelUsage).sort()).toEqual(['(other)', 'claude-sonnet-5-5 (fast)']);
    expect(summary.costState!.modelUsage['(other)']).toMatchObject({
      inputTokens: 6,
      costUSD: 6,
      cacheCreationEphemeral5mInputTokens: 6,
      cacheCreationEphemeral1hInputTokens: null,
    });
    expect(summary.responses.map((r) => r.model)).toEqual(['(other)', '<weird>']);
  });

  it('parses a 2 MB line', async () => {
    const big = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-11-01T10:00:00.000Z',
      message: { id: 'msg_big', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'x'.repeat(2 * 1024 * 1024) }], usage },
    });
    const summary = await parseText(lines(big, assistantLine({}, { id: 'msg_after' })));
    expect(summary.responses.map((r) => r.msgId)).toEqual(['msg_big', 'msg_after']);
    expect(summary.stats.malformed).toBe(0);
  });

  it('handles multi-byte characters split across read chunks', async () => {
    const text = 'ą'.repeat(100_000);
    const summary = await parseText(lines(JSON.stringify({ type: 'mode', note: text }), '{"type":"mode"}'));
    expect(summary.stats).toMatchObject({ lines: 2, malformed: 0 });
  });

  it('marks subagent-style records as sidechain', async () => {
    const summary = await parseText(lines(assistantLine({ isSidechain: true, gitBranch: '' })));
    expect(summary.responses[0]).toMatchObject({ isSidechain: true, gitBranch: null });
  });

  it('keeps safe tool names, stores others as (other) and fingerprints the raw name', async () => {
    const call = (name: string): unknown[] => [{ type: 'tool_use', id: `t_${name.length}`, name, input: {} }];
    const raw = 'bad name\nwith newline';
    const summary = await parseText(
      lines(
        assistantLine({}, { id: 'm1', content: call('mcp__srv__tool.v1:x') }),
        assistantLine({}, { id: 'm2', content: call(raw) }),
        assistantLine({}, { id: 'm3', content: call('n'.repeat(129)) }),
      ),
    );
    expect(summary.responses.map((r) => r.toolCalls[0]!.name)).toEqual(['mcp__srv__tool.v1:x', '(other)', '(other)']);
    expect(summary.responses[1]!.toolCalls[0]!.fingerprint).toBe(fp.call(raw, {}));
  });

  it('treats an unsafe message.id like a missing one', async () => {
    const summary = await parseText(
      lines(assistantLine({}, { id: 'has space' }), assistantLine({}, { id: 'i'.repeat(129) }), assistantLine({}, { id: 'msg_ok-1' })),
    );
    expect(summary.responses.map((r) => r.msgId)).toEqual(['msg_ok-1']);
    expect(summary.stats.missingFields['assistant.message.id']).toBe(2);
  });

  it('treats an unsafe tool_use_id like a missing one and keeps the call with an empty id', async () => {
    const result = (id: string): string =>
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } });
    const summary = await parseText(
      lines(
        result('toolu_ok'),
        result('bad id'),
        result('t'.repeat(129)),
        assistantLine({}, { content: [{ type: 'tool_use', id: 'bad id', name: 'Read', input: {} }] }),
      ),
    );
    expect(summary.toolResults.map((r) => r.toolUseId)).toEqual(['toolu_ok']);
    expect(summary.stats.missingFields['tool_result.tool_use_id']).toBe(2);
    expect(summary.stats.missingFields['tool_use.id']).toBe(1);
    expect(summary.responses[0]!.toolCalls).toMatchObject([{ toolUseId: '', name: 'Read' }]);
  });

  it('keeps safe branches and stores others as (other)', async () => {
    const summary = await parseText(
      lines(
        JSON.stringify({ type: 'mode', gitBranch: 'bad\nbranch' }),
        assistantLine({ gitBranch: 'b'.repeat(201) }, { id: 'm1' }),
        assistantLine({ gitBranch: 'feature/ok branch' }, { id: 'm2' }),
      ),
    );
    expect(summary.firstGitBranch).toBe('(other)');
    expect(summary.responses.map((r) => r.gitBranch)).toEqual(['(other)', 'feature/ok branch']);
  });

  it('stores branches with C1 controls, format characters or line separators as (other)', async () => {
    const unsafe = ['a\u0085b', 'a\u009bb', 'a\u200eb', 'a\u202eb', 'a\ufeffb', 'a\u2028b', 'a\u2029b'];
    const summary = await parseText(
      lines(...unsafe.map((gitBranch, i) => assistantLine({ gitBranch }, { id: `m${i}` })), assistantLine({ gitBranch: 'feat/zażółć-1' }, { id: 'm9' })),
    );
    expect(summary.responses.map((r) => r.gitBranch)).toEqual([...unsafe.map(() => '(other)'), 'feat/zażółć-1']);
  });

  it('does not double a tool_use repeated on later lines of one message', async () => {
    const block = { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} };
    const summary = await parseText(
      lines(
        assistantLine({ apiBlockIndex: 0 }, { content: [block] }),
        assistantLine({ apiBlockIndex: 0 }, { content: [block] }),
        assistantLine({ apiBlockIndex: 1 }, { content: [{ ...block, id: 'toolu_2' }] }),
      ),
    );
    expect(summary.responses[0]!.toolCalls.map((c) => c.toolUseId)).toEqual(['toolu_1', 'toolu_2']);
  });

  it('stores no content', async () => {
    const { summary, fixture } = await parseSteps(
      [
        { human: 'string' },
        { human: 'list' },
        resp({ thinking: true, text: true, tools: [{ name: 'Read' }, { name: 'Bash', error: 'boom' }] }),
        { compact: true },
        { meta: true },
        { unknown: 'weird-new-type' },
        { malformed: true },
        { truncated: true },
      ],
      { title: true, subagents: [{ id: 'abc', agentType: 'Explore', model: 'claude-opus-5-5', steps: [resp()] }] },
    );
    const json = JSON.stringify(summary).toLowerCase();
    const canaries = fixture.canaries.filter((c) => !['branch', 'project'].includes(c.kind));
    expect(canaries.length).toBeGreaterThan(0);
    for (const c of canaries) expect(json).not.toContain(c.value.toLowerCase());
  });

  it('readTitle returns the last ai-title cut to 80 characters, or null', async () => {
    const path = join(tmp(), 't.jsonl');
    writeFileSync(path, lines('{"type":"mode"}'));
    expect(await claudeCodeAdapter.readTitle(path)).toBeNull();

    writeFileSync(
      path,
      lines(
        JSON.stringify({ type: 'ai-title', aiTitle: 'First title' }),
        '{"type":"ai-title", broken',
        JSON.stringify({ type: 'ai-title', aiTitle: `  Second\n\t title   ${'y'.repeat(100)}` }),
        JSON.stringify({ type: 'mode', note: '"ai-title"' }),
      ),
    );
    const title = await claudeCodeAdapter.readTitle(path);
    expect(title).toHaveLength(80);
    expect(title!.startsWith('Second title yyy')).toBe(true);

    const fixture = await writeFixture(tmp(), { seed: 3, sessions: [{ main: [resp()], title: 'Short  one' }] });
    expect(await claudeCodeAdapter.readTitle(fixture.sessions[0]!.mainPath)).toBe('Short one');
  });

  it('reads lines that span read chunks, with multibyte characters, in both readers', async () => {
    const path = join(tmp(), 'long.jsonl');
    // Lines far longer than one read chunk (64 KiB), with a 2 byte character at every position.
    const pad = '\u00e9'.repeat(70_000);
    writeFileSync(
      path,
      lines(
        JSON.stringify({ type: 'mode', note: pad }),
        JSON.stringify({ type: 'ai-title', aiTitle: `\u00e9t\u00e9 ${pad}` }),
        JSON.stringify({ type: 'mode', note: pad }),
      ),
    );
    const title = await claudeCodeAdapter.readTitle(path);
    expect(title).toBe(`\u00e9t\u00e9 ${'\u00e9'.repeat(76)}`);
    const summary = await claudeCodeAdapter.parseFile(path, fp);
    expect(summary.stats).toMatchObject({ lines: 3, malformed: 0, truncatedLast: false });
  });

  it('rejects when the file does not exist', async () => {
    await expect(claudeCodeAdapter.parseFile(join(tmp(), 'missing.jsonl'), fp)).rejects.toThrow();
  });
});
