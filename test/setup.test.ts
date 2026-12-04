import os from 'node:os';
import { describe, expect, it } from 'vitest';

describe('test setup', () => {
  it('isolates the home directory and agent-ledger env from the real machine', () => {
    expect(os.homedir().startsWith(os.tmpdir())).toBe(true);
    expect(process.env.AGENT_LEDGER_CLAUDE_DIR?.startsWith(os.tmpdir())).toBe(true);
    expect(process.env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });
});
