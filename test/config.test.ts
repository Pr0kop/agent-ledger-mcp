import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { loadPricing } from '../src/pricing.js';
import { loadTable } from './helpers.js';

describe('loadConfig', () => {
  it('uses defaults under the home directory', () => {
    expect(loadConfig({}, '/w', '/h')).toEqual({
      claudeDir: '/h/.claude',
      configDir: '/h/.config/agent-ledger',
      cacheDir: '/h/.cache/agent-ledger',
      labels: 'basic',
      labelsInvalid: false,
      pricingOverridePath: '/h/.config/agent-ledger/pricing.json',
      sessionIdEnv: null,
      cwd: '/w',
      relativePathsIgnored: 0,
    });
  });

  it('normalizes absolute directory values, so .. never walks through a folder that does not exist', () => {
    const c = loadConfig(
      {
        AGENT_LEDGER_CLAUDE_DIR: '/x//claude/.',
        AGENT_LEDGER_CONFIG_DIR: '/x/missing/../cfg/',
        AGENT_LEDGER_CACHE_DIR: '/x/a/missing/../../cache',
        AGENT_LEDGER_PRICING: '/x/p/../p.json',
      },
      '/w',
      '/h',
    );
    expect(c).toMatchObject({ claudeDir: '/x/claude', configDir: '/x/cfg', cacheDir: '/x/cache' });
    // The override is a file that is only read: it is used as given, as the file system reads it.
    expect(c.pricingOverridePath).toBe('/x/p/../p.json');
    const xdg = loadConfig({ XDG_CONFIG_HOME: '/y/missing/../conf', XDG_CACHE_HOME: '/y/c/..//cache' }, '/w', '/h');
    expect(xdg).toMatchObject({ configDir: '/y/conf/agent-ledger', cacheDir: '/y/cache/agent-ledger' });
  });

  it('applies a pricing override named with .. after a symbolic link, as the file system resolves it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-ledger-config-'));
    try {
      mkdirSync(join(root, 'real', 'sub'), { recursive: true });
      symlinkSync(join(root, 'real', 'sub'), join(root, 'link'));
      writeFileSync(join(root, 'real', 'p.json'), JSON.stringify({ models: { 'claude-opus-5-5': { input: 99 } } }));
      const c = loadConfig({ AGENT_LEDGER_PRICING: `${root}/link/../p.json` }, '/w', '/h');
      const { table, overrideInvalid } = await loadPricing(loadTable('pricing.json'), c.pricingOverridePath);
      expect(overrideInvalid).toBe(false);
      expect(table.models['claude-opus-5-5']?.input).toBe(99);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('treats a relative value of a path variable as unset and counts it', () => {
    const relative = loadConfig(
      {
        AGENT_LEDGER_CLAUDE_DIR: 'claude',
        CLAUDE_CONFIG_DIR: '/b',
        AGENT_LEDGER_CONFIG_DIR: './cfg',
        XDG_CONFIG_HOME: '/xc',
        AGENT_LEDGER_CACHE_DIR: 'cache',
        XDG_CACHE_HOME: 'xk',
        AGENT_LEDGER_PRICING: 'p.json',
      },
      '/w',
      '/h',
    );
    expect(relative).toMatchObject({
      claudeDir: '/b',
      configDir: '/xc/agent-ledger',
      cacheDir: '/h/.cache/agent-ledger',
      pricingOverridePath: '/xc/agent-ledger/pricing.json',
      relativePathsIgnored: 5,
    });
    expect(loadConfig({ CLAUDE_CONFIG_DIR: '~/claude' }, '/w', '/h')).toMatchObject({ claudeDir: '/h/.claude', relativePathsIgnored: 1 });
    expect(loadConfig({ AGENT_LEDGER_CLAUDE_DIR: '' }, '/w', '/h').relativePathsIgnored).toBe(0);
  });

  it('prefers AGENT_LEDGER_CLAUDE_DIR over CLAUDE_CONFIG_DIR over ~/.claude', () => {
    expect(
      loadConfig({ AGENT_LEDGER_CLAUDE_DIR: '/a', CLAUDE_CONFIG_DIR: '/b' }, '/w', '/h').claudeDir,
    ).toBe('/a');
    expect(loadConfig({ CLAUDE_CONFIG_DIR: '/b' }, '/w', '/h').claudeDir).toBe('/b');
    expect(loadConfig({}, '/w', '/h').claudeDir).toBe('/h/.claude');
  });

  it('honours XDG dirs, AGENT_LEDGER_CONFIG_DIR, AGENT_LEDGER_CACHE_DIR and AGENT_LEDGER_PRICING', () => {
    const xdg = loadConfig({ XDG_CONFIG_HOME: '/xc', XDG_CACHE_HOME: '/xk' }, '/w', '/h');
    expect(xdg.configDir).toBe('/xc/agent-ledger');
    expect(xdg.cacheDir).toBe('/xk/agent-ledger');
    expect(xdg.pricingOverridePath).toBe('/xc/agent-ledger/pricing.json');

    const explicit = loadConfig(
      {
        XDG_CONFIG_HOME: '/xc',
        XDG_CACHE_HOME: '/xk',
        AGENT_LEDGER_CONFIG_DIR: '/cfg',
        AGENT_LEDGER_CACHE_DIR: '/cache',
      },
      '/w',
      '/h',
    );
    expect(explicit.configDir).toBe('/cfg');
    expect(explicit.cacheDir).toBe('/cache');
    expect(explicit.pricingOverridePath).toBe('/cfg/pricing.json');

    expect(loadConfig({ AGENT_LEDGER_PRICING: '/p.json' }, '/w', '/h').pricingOverridePath).toBe(
      '/p.json',
    );
  });

  it('reads CLAUDE_CODE_SESSION_ID', () => {
    expect(loadConfig({ CLAUDE_CODE_SESSION_ID: 'abc' }, '/w', '/h').sessionIdEnv).toBe('abc');
    expect(loadConfig({ CLAUDE_CODE_SESSION_ID: '' }, '/w', '/h').sessionIdEnv).toBeNull();
  });

  it('parses AGENT_LEDGER_LABELS case-insensitively and fails closed to none', () => {
    expect(loadConfig({ AGENT_LEDGER_LABELS: 'FULL' }, '/w', '/h')).toMatchObject({
      labels: 'full',
      labelsInvalid: false,
    });
    expect(loadConfig({ AGENT_LEDGER_LABELS: ' none ' }, '/w', '/h')).toMatchObject({
      labels: 'none',
      labelsInvalid: false,
    });
    expect(loadConfig({ AGENT_LEDGER_LABELS: '' }, '/w', '/h')).toMatchObject({
      labels: 'basic',
      labelsInvalid: false,
    });
    expect(loadConfig({ AGENT_LEDGER_LABELS: 'everything' }, '/w', '/h')).toMatchObject({
      labels: 'none',
      labelsInvalid: true,
    });
  });
});
