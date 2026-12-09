import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PATH_VARIABLES } from '../src/config.js';
import { TOOL_NAMES } from '../src/tools/register.js';
import { VERSION } from '../src/version.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const readJson = (path: string): unknown => JSON.parse(read(path));

interface Manifest {
  name: string;
  description: string;
  version: string;
}
interface Marketplace {
  name: string;
  plugins: (Manifest & { source: string })[];
}

/** Variables src/config.ts reads today: the list derived from it must contain them all. */
const KNOWN_ENV_VARS = [
  'AGENT_LEDGER_CLAUDE_DIR',
  'CLAUDE_CONFIG_DIR',
  'AGENT_LEDGER_LABELS',
  'AGENT_LEDGER_PRICING',
  'AGENT_LEDGER_CONFIG_DIR',
  'AGENT_LEDGER_CACHE_DIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'CLAUDE_CODE_SESSION_ID',
];

const SCANNED = [
  'README.md',
  'LICENSE',
  'skills',
  '.claude-plugin',
  '.mcp.json',
  '.github',
  'src',
  'test',
  'eval',
  'scripts',
  'docs',
  'pricing.json',
  'package.json',
  'eslint.config.js',
  'tsconfig.json',
  'vitest.config.ts',
  'vitest.eval.config.ts',
  '.gitignore',
  '.gitattributes',
];

/** Whole step lines, so a commented-out step does not count. */
const CI_STEPS = [
  /^ +- run: npm ci --ignore-scripts$/m,
  /^ +- run: npm run typecheck$/m,
  /^ +- run: npm run lint$/m,
  /^ +- run: npm test$/m,
  /^ +- run: npm run eval$/m,
  /^ +- run: npm run check:dist$/m,
];

/** True when `name` appears as a whole word, so a prefix of a longer documented name does not count. */
const mentions = (text: string, name: string): boolean => new RegExp(`\\b${name}\\b`).test(text);

/** Every `env.NAME` that src/config.ts reads plus its path variables, sorted and without duplicates. */
function configEnvVars(): string[] {
  const names = [...read('src/config.ts').matchAll(/env\.([A-Z_]+)/g)].map((m) => m[1] ?? '');
  return [...new Set([...names, ...PATH_VARIABLES])].sort();
}

function filesUnder(path: string): string[] {
  const full = join(ROOT, path);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => {
      const child = join(path, entry.name);
      if (entry.isDirectory()) return filesUnder(child);
      return entry.isFile() ? [child] : [];
    });
}

/** Splits a Markdown file into its `key: value` frontmatter and the body after it. */
function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (match === null) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  for (const line of (match[1] ?? '').split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { fields, body: text.slice(match[0].length) };
}

describe('plugin packaging', () => {
  it('plugin.json and marketplace.json agree with package.json', () => {
    const pkg = readJson('package.json') as { version: string };
    const plugin = readJson('.claude-plugin/plugin.json') as Manifest;
    const market = readJson('.claude-plugin/marketplace.json') as Marketplace;
    expect(plugin.name).toBe('agent-ledger');
    expect(plugin.version).toBe(pkg.version);
    expect(plugin.version).toBe(VERSION);
    expect(market.name).toBe('agent-ledger');
    expect(market.plugins).toHaveLength(1);
    const [entry] = market.plugins;
    expect(entry?.name).toBe('agent-ledger');
    expect(entry?.version).toBe(pkg.version);
    expect(entry?.source).toBe('./');
    expect(entry?.description).toBe(plugin.description);
  });

  it('.mcp.json starts the bundled server', () => {
    const mcp = readJson('.mcp.json');
    expect(mcp).toEqual({ 'agent-ledger': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/dist/server.js'] } });
    expect(existsSync(join(ROOT, 'dist/server.js'))).toBe(true);
  });

  it('the skill has its frontmatter and stays short', () => {
    const { fields, body } = frontmatter(read('skills/cost-review/SKILL.md'));
    expect(fields.name).toBe('cost-review');
    expect(fields.description).toContain('cost');
    expect(body.trim()).not.toBe('');
    expect(body.replace(/\n+$/, '').split('\n').length).toBeLessThanOrEqual(60);
  });

  it('README names every tool and environment variable', () => {
    const envVars = configEnvVars();
    expect(envVars.length).toBeGreaterThan(0);
    expect(envVars).toEqual(expect.arrayContaining(KNOWN_ENV_VARS));
    const readme = read('README.md');
    for (const name of [...TOOL_NAMES, ...envVars]) {
      expect(mentions(readme, name), `README mentions ${name}`).toBe(true);
    }
  });

  it('LICENSE is MIT and names the copyright holder', () => {
    const license = read('LICENSE');
    expect(license).toContain('MIT License');
    expect(license).toContain('Copyright (c) 2026 Bartłomiej Prokopczuk');
  });

  it('README points at the third-party notices shipped in dist', () => {
    expect(read('README.md')).toContain('`dist/THIRD_PARTY_NOTICES.txt`');
    expect(existsSync(join(ROOT, 'dist/THIRD_PARTY_NOTICES.txt'))).toBe(true);
    expect(read('.gitattributes').split('\n')).toContain('dist/** -text');
  });

  it('CI runs every check on Node 22 and 24', () => {
    const ci = read('.github/workflows/ci.yml');
    // Whole blocks: blank and comment lines do not end a YAML block, so each match runs to the next top-level key.
    // Triggers: push to main and pull_request, nothing else.
    expect(ci).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n(?:[ \t]*(?:#.*)?\n)+(?=[a-z])/m);
    // Exactly one top-level scope, and no job may widen it with its own block.
    expect(ci).toMatch(/^permissions:\n {2}contents: read\n(?:[ \t]*(?:#.*)?\n)+(?=[a-z])/m);
    expect(ci).not.toMatch(/^ +permissions:/m);
    expect(ci).toMatch(/^ +node: \[22, 24\]$/m);
    expect(ci).toMatch(/^ {6}fail-fast: false$/m);
    // Actions are pinned to a full commit sha; the comment names the release.
    expect(ci).toMatch(/^ +- uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1$/m);
    expect(ci).toMatch(/^ +- uses: actions\/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7\.2\.0$/m);
    for (const use of ci.matchAll(/^ +- uses: (\S+)/gm)) expect(use[1]).toMatch(/@[0-9a-f]{40}$/);
    expect(ci).not.toMatch(/^ +- run: npm ci$/m);
    expect(ci).toMatch(/^ +node-version: \$\{\{ matrix\.node \}\}$/m);
    for (const step of CI_STEPS) expect(ci).toMatch(step);
  });

  it('Dependabot keeps the pinned workflow actions up to date, monthly', () => {
    expect(read('.github/dependabot.yml')).toBe(
      ['version: 2', 'updates:', '  - package-ecosystem: github-actions', '    directory: "/"', '    schedule:', '      interval: monthly', ''].join('\n'),
    );
  });

  it('project text files contain no em dash', () => {
    const offenders: string[] = [];
    for (const file of SCANNED.flatMap((path) => filesUnder(path))) {
      read(file)
        .split('\n')
        .forEach((line, index) => {
          if (line.includes('\u2014')) offenders.push(`${file}:${index + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
