import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';
import { options } from './esbuild-options.mjs';

const COMMITTED = 'dist';
const FRESH = join('.cache', 'dist-check');

async function files(dir) {
  try {
    return (await readdir(dir)).sort();
  } catch {
    return [];
  }
}

async function content(dir, name) {
  try {
    return await readFile(join(dir, name));
  } catch {
    return null;
  }
}

await rm(FRESH, { recursive: true, force: true });
await build(options(FRESH));

const names = [...new Set([...(await files(FRESH)), ...(await files(COMMITTED))])].sort();
for (const name of names) {
  const fresh = await content(FRESH, name);
  const committed = await content(COMMITTED, name);
  if (fresh === null || committed === null || !fresh.equals(committed)) {
    console.log(`dist is stale: ${name}`);
    process.exit(1);
  }
}
console.log('dist is fresh');
