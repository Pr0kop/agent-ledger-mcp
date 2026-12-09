import os from 'node:os';
import { describe, expect, it } from 'vitest';

describe('test setup', () => {
  it('isolates the home directory and agent-ledger env from the real machine', () => {
    const inTmp = (value: string | undefined): boolean => value !== undefined && value.startsWith(os.tmpdir());
    expect(inTmp(os.homedir())).toBe(true);
    expect(inTmp(process.env.HOME)).toBe(true);
    expect(inTmp(process.env.USERPROFILE)).toBe(true);
    expect(inTmp(process.env.XDG_CONFIG_HOME)).toBe(true);
    expect(inTmp(process.env.XDG_CACHE_HOME)).toBe(true);
    expect(inTmp(process.env.AGENT_LEDGER_CLAUDE_DIR)).toBe(true);
    // Every variable test/setup.ts removes: none may reach a test from the machine it runs on.
    for (const name of [
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CONFIG_DIR',
      'AGENT_LEDGER_LABELS',
      'AGENT_LEDGER_PRICING',
      'AGENT_LEDGER_CONFIG_DIR',
      'AGENT_LEDGER_CACHE_DIR',
    ]) {
      expect(process.env[name], name).toBeUndefined();
    }
  });
});
