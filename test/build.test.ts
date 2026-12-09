import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildInto, bundle, NOTICES_FILE, thirdPartyNotices } from '../scripts/bundle.mjs';

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-build-'));
  roots.push(dir);
  return dir;
}

/** The packages bundled today; a bundle that drops or adds one must update its notices and this list. */
const BUNDLED = [
  '@modelcontextprotocol/sdk',
  'ajv',
  'ajv-formats',
  'fast-deep-equal',
  'fast-uri',
  'json-schema-traverse',
  'zod',
  'zod-to-json-schema',
];

describe('third-party notices', () => {
  it('dist names every bundled package with its version, license and license text', async () => {
    const out = join(tmp(), 'dist');
    mkdirSync(out);
    const metafile = await bundle(out);
    const dirs = new Set<string>();
    for (const input of Object.keys(metafile.inputs)) {
      const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
      if (match?.[1] !== undefined) dirs.add(match[1]);
    }
    const notices = readFileSync(join('dist', NOTICES_FILE), 'utf8');
    expect(readFileSync(join(out, NOTICES_FILE), 'utf8')).toBe(notices);
    const names: string[] = [];
    for (const dir of dirs) {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string; version: string; license: string };
      names.push(pkg.name);
      expect(notices).toContain(`\n${pkg.name} ${pkg.version}\nLicense: ${pkg.license}\n`);
      const license = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
      expect(license, pkg.name).toBeDefined();
      expect(notices).toContain(readFileSync(join(dir, license!), 'utf8').replace(/\r\n?/g, '\n').trim());
    }
    expect(names.sort()).toEqual(BUNDLED);
    expect(notices).not.toContain('\r');
    expect(notices).not.toContain(process.cwd());
  });

  it('is the same for inputs listed in any order and fails for a package without a license file', async () => {
    const root = tmp();
    for (const [name, license] of [
      ['b-pkg', 'MIT'],
      ['a-pkg', 'ISC'],
    ] as const) {
      mkdirSync(join(root, 'node_modules', name), { recursive: true });
      writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0', license }));
      writeFileSync(join(root, 'node_modules', name, 'LICENSE'), `${name} license\r\n`);
    }
    const inputs = (keys: string[]) => ({ inputs: Object.fromEntries(keys.map((k) => [k, { bytes: 1, imports: [] }])), outputs: {} });
    const one = await thirdPartyNotices(inputs(['node_modules/b-pkg/x.js', 'src/a.ts', 'node_modules/a-pkg/y.js']), root);
    const two = await thirdPartyNotices(inputs(['node_modules/a-pkg/y.js', 'node_modules/b-pkg/x.js']), root);
    expect(one).toBe(two);
    expect(one.indexOf('a-pkg 1.0.0')).toBeLessThan(one.indexOf('b-pkg 1.0.0'));
    expect(one).toContain('a-pkg license\n');

    rmSync(join(root, 'node_modules', 'a-pkg', 'LICENSE'));
    await expect(thirdPartyNotices(inputs(['node_modules/a-pkg/y.js']), root)).rejects.toThrow('a-pkg ships no license file');
  });
});

describe('buildInto', () => {
  it('replaces the output dir only after a successful build and leaves no work dir behind', async () => {
    const root = tmp();
    const out = join(root, 'dist');
    const work = join(root, 'work');
    mkdirSync(out);
    writeFileSync(join(out, 'old.js'), 'old');

    await expect(
      buildInto(out, work, (dir) => {
        writeFileSync(join(dir, 'half.js'), 'half');
        return Promise.reject(new Error('build failed'));
      }),
    ).rejects.toThrow('build failed');
    expect(readdirSync(out)).toEqual(['old.js']);
    expect(readdirSync(work)).toEqual([]);

    await buildInto(out, work, (dir) => {
      writeFileSync(join(dir, 'new.js'), 'new');
      return Promise.resolve();
    });
    expect(readdirSync(out)).toEqual(['new.js']);
    expect(statSync(out).mode & 0o777).toBe(0o755);
    expect(readdirSync(work)).toEqual([]);

    // A first build, with no output dir yet.
    const first = join(root, 'first');
    await buildInto(first, work, (dir) => {
      writeFileSync(join(dir, 'a.js'), 'a');
      return Promise.resolve();
    });
    expect(existsSync(join(first, 'a.js'))).toBe(true);
  });
});
