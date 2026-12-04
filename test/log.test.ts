import { describe, expect, it } from 'vitest';
import { createMemoryLogger, createStderrLogger, type LogFields } from '../src/log.js';

describe('logger', () => {
  it('writes the event name and numeric fields only', () => {
    const l = createMemoryLogger();
    l.event('ledger_loaded', { sessions: 3, cache_hit: true });
    expect(l.lines).toEqual(['agent-ledger ledger_loaded {"sessions":3,"cache_hit":true}']);
  });

  it('writes the bare event name without fields', () => {
    const l = createMemoryLogger();
    l.event('server_started');
    expect(l.lines).toEqual(['agent-ledger server_started']);
  });

  it('drops field keys outside /^[a-z_]{1,40}$/', () => {
    const l = createMemoryLogger();
    l.event('tool_failed', { ok_key: 1, 'Bad Key': 2, '/etc/passwd': 3, ['a'.repeat(41)]: 4 });
    expect(l.lines).toEqual(['agent-ledger tool_failed {"ok_key":1}']);
    l.event('tool_failed', { 'Bad Key': 2 });
    expect(l.lines[1]).toBe('agent-ledger tool_failed');
  });

  it('drops values that are not finite numbers or booleans', () => {
    const l = createMemoryLogger();
    const fields = {
      msg: 'ENOENT: /home/u/secret.txt',
      obj: { a: 1 },
      nothing: null,
      nan: Number.NaN,
      inf: Infinity,
      count: 2,
      flag: false,
    } as unknown as LogFields;
    l.event('tool_failed', fields);
    expect(l.lines).toEqual(['agent-ledger tool_failed {"count":2,"flag":false}']);
    l.event('tool_failed', { msg: 'x' } as unknown as LogFields);
    expect(l.lines[1]).toBe('agent-ledger tool_failed');
  });

  it('does not let a __proto__ key swallow or alter the fields', () => {
    const l = createMemoryLogger();
    const fields = JSON.parse('{"__proto__":1,"ok":2}') as LogFields;
    l.event('tool_failed', fields);
    expect(l.lines).toEqual(['agent-ledger tool_failed {"ok":2}']);
  });

  it('the stderr logger appends a newline and uses the injected writer', () => {
    const out: string[] = [];
    createStderrLogger((line) => out.push(line)).event('cache_reset', { entries: 2 });
    expect(out).toEqual(['agent-ledger cache_reset {"entries":2}\n']);
  });
});
