import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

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
    });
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
