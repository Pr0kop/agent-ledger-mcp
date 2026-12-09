import { isAbsolute, join, resolve } from 'node:path';
import type { LabelMode } from './types.js';

export interface Config {
  claudeDir: string;
  configDir: string;
  cacheDir: string;
  labels: LabelMode;
  labelsInvalid: boolean;
  pricingOverridePath: string;
  sessionIdEnv: string | null;
  cwd: string;
  /** Relative path variables count as unset: they would follow the server's cwd. */
  relativePathsIgnored: number;
}

export const PATH_VARIABLES = [
  'AGENT_LEDGER_CLAUDE_DIR',
  'CLAUDE_CONFIG_DIR',
  'AGENT_LEDGER_CONFIG_DIR',
  'AGENT_LEDGER_CACHE_DIR',
  'AGENT_LEDGER_PRICING',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
] as const;
type PathVariable = (typeof PATH_VARIABLES)[number];

function parseLabels(raw: string | undefined): { labels: LabelMode; invalid: boolean } {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return { labels: 'basic', invalid: false };
  if (value === 'basic' || value === 'none' || value === 'full') {
    return { labels: value, invalid: false };
  }
  return { labels: 'none', invalid: true };
}

export function loadConfig(
  env: Record<string, string | undefined>,
  cwd: string,
  homedir: string,
): Config {
  const paths: Partial<Record<PathVariable, string>> = {};
  let relativePathsIgnored = 0;
  for (const name of PATH_VARIABLES) {
    const value = env[name];
    if (value === undefined || value === '') continue;
    // Directories are normalized so `..` never walks through a folder created on the way; the pricing file is only
    // read, so `..` keeps its file system meaning after a symlink.
    if (isAbsolute(value)) paths[name] = name === 'AGENT_LEDGER_PRICING' ? value : resolve(value);
    else relativePathsIgnored++;
  }
  const claudeDir = paths.AGENT_LEDGER_CLAUDE_DIR ?? paths.CLAUDE_CONFIG_DIR ?? join(homedir, '.claude');
  const configDir =
    paths.AGENT_LEDGER_CONFIG_DIR ?? join(paths.XDG_CONFIG_HOME ?? join(homedir, '.config'), 'agent-ledger');
  const cacheDir = paths.AGENT_LEDGER_CACHE_DIR ?? join(paths.XDG_CACHE_HOME ?? join(homedir, '.cache'), 'agent-ledger');
  const { labels, invalid } = parseLabels(env.AGENT_LEDGER_LABELS);
  return {
    claudeDir,
    configDir,
    cacheDir,
    labels,
    labelsInvalid: invalid,
    pricingOverridePath: paths.AGENT_LEDGER_PRICING ?? join(configDir, 'pricing.json'),
    sessionIdEnv: env.CLAUDE_CODE_SESSION_ID || null,
    cwd,
    relativePathsIgnored,
  };
}
