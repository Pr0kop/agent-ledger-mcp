import { join } from 'node:path';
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
}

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
  const claudeDir = env.AGENT_LEDGER_CLAUDE_DIR || env.CLAUDE_CONFIG_DIR || join(homedir, '.claude');
  const configDir =
    env.AGENT_LEDGER_CONFIG_DIR ||
    join(env.XDG_CONFIG_HOME || join(homedir, '.config'), 'agent-ledger');
  const cacheDir =
    env.AGENT_LEDGER_CACHE_DIR ||
    join(env.XDG_CACHE_HOME || join(homedir, '.cache'), 'agent-ledger');
  const { labels, invalid } = parseLabels(env.AGENT_LEDGER_LABELS);
  return {
    claudeDir,
    configDir,
    cacheDir,
    labels,
    labelsInvalid: invalid,
    pricingOverridePath: env.AGENT_LEDGER_PRICING || join(configDir, 'pricing.json'),
    sessionIdEnv: env.CLAUDE_CODE_SESSION_ID || null,
    cwd,
  };
}
