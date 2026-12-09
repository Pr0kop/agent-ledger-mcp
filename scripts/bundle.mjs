import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';
import { options, ROOT } from './esbuild-options.mjs';

export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';
const RULE = '='.repeat(80);
const THIN_RULE = '-'.repeat(80);
const LICENSE_FILE = /^(licen[cs]e|copying)([.-]|$)/i;
// The package dir of a bundled file: the part up to the last node_modules/<name> or node_modules/@scope/<name>.
const PACKAGE_PATH = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//;

// Code unit order, so the output does not depend on the locale.
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const normalize = (text) => text.replace(/\r\n?/g, '\n').trim();

async function licenseText(dir, name) {
  const files = (await readdir(dir)).filter((file) => LICENSE_FILE.test(file)).sort(compare);
  if (files.length === 0) throw new Error(`${name} ships no license file; add its notice before bundling it`);
  const texts = await Promise.all(files.map(async (file) => normalize(await readFile(join(dir, file), 'utf8'))));
  return { source: files.join(', '), text: texts.join('\n\n') };
}

/** The notices of every package the bundles contain, sorted by name and version, with the license text each package ships. */
export async function thirdPartyNotices(metafile, baseDir = ROOT) {
  const packages = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const match = PACKAGE_PATH.exec(input.replace(/\\/g, '/'));
    if (match !== null) packages.set(match[1], match[2]);
  }
  const entries = await Promise.all(
    [...packages].map(async ([path, name]) => {
      const dir = join(baseDir, path);
      const { version, license } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      if (typeof license !== 'string' || license === '') throw new Error(`${name} declares no license`);
      const { source, text } = await licenseText(dir, name);
      const block = [RULE, `${name} ${version}`, `License: ${license}`, `Text from: ${source}`, THIN_RULE, text, ''].join('\n');
      return { name, version, block };
    }),
  );
  entries.sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version));
  const preamble = [
    'Third-party notices',
    '',
    'server.js and cli.js bundle the packages listed below. Each entry gives the',
    'package name and version, its license and the license text the package ships.',
    '',
  ].join('\n');
  return [preamble, ...entries.map((entry) => entry.block)].join('\n');
}

/** Bundles server.js and cli.js into outdir and writes the notices of the packages they contain. */
export async function bundle(outdir) {
  const { metafile } = await build(options(outdir));
  await writeFile(join(outdir, NOTICES_FILE), await thirdPartyNotices(metafile));
  return metafile;
}

const isErrno = (error, code) => typeof error === 'object' && error !== null && error.code === code;

/**
 * Builds into a fresh dir under workDir and swaps it in as outDir only when the build succeeded,
 * so a failed build leaves the previous bundle in place. workDir must be on outDir's file system.
 */
export async function buildInto(outDir, workDir, make = bundle) {
  await mkdir(workDir, { recursive: true });
  const fresh = await mkdtemp(join(workDir, 'dist-build-'));
  const previous = `${fresh}-previous`;
  try {
    // mkdtemp creates the dir with mode 0700; the bundle dir is an ordinary directory.
    await chmod(fresh, 0o755);
    await make(fresh);
  } catch (error) {
    await rm(fresh, { recursive: true, force: true });
    throw error;
  }
  let moved = false;
  try {
    await rename(outDir, previous);
    moved = true;
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) {
      await rm(fresh, { recursive: true, force: true });
      throw error;
    }
  }
  try {
    await rename(fresh, outDir);
  } catch (error) {
    if (moved) await rename(previous, outDir);
    await rm(fresh, { recursive: true, force: true });
    throw error;
  }
  if (moved) await rm(previous, { recursive: true, force: true });
}
