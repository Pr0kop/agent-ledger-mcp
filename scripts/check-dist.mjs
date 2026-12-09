import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { bundle } from './bundle.mjs';
import { ROOT } from './esbuild-options.mjs';

const COMMITTED = join(ROOT, 'dist');
const FRESH = join(ROOT, '.cache', 'dist-check');

const isMissing = (error) => typeof error === 'object' && error !== null && error.code === 'ENOENT';

/** The sorted file names of dir; none when dir does not exist. Any other failure stops the check. */
async function files(dir) {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** The bytes of dir/name; null when the file does not exist. Any other failure stops the check. */
async function content(dir, name) {
  try {
    return await readFile(join(dir, name));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

await rm(FRESH, { recursive: true, force: true });
await bundle(FRESH);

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
