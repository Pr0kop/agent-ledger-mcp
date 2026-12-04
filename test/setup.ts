import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'agent-ledger-home-'));
const home = join(root, 'home');
const configHome = join(root, 'xdg-config');
const cacheHome = join(root, 'xdg-cache');
for (const dir of [home, configHome, cacheHome]) mkdirSync(dir, { recursive: true });

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = configHome;
process.env.XDG_CACHE_HOME = cacheHome;
process.env.AGENT_LEDGER_CLAUDE_DIR = join(root, 'claude');

for (const name of [
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CONFIG_DIR',
  'AGENT_LEDGER_LABELS',
  'AGENT_LEDGER_PRICING',
  'AGENT_LEDGER_CONFIG_DIR',
  'AGENT_LEDGER_CACHE_DIR',
]) {
  delete process.env[name];
}
