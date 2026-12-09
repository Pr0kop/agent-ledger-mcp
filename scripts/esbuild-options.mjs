import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every input path in the bundle and the metafile is relative to this. */
export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const ENTRIES = { server: 'src/bin/server.ts', cli: 'src/bin/cli.ts' };

export function options(outdir) {
  return {
    absWorkingDir: ROOT,
    entryPoints: ENTRIES,
    outdir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    minify: false,
    legalComments: 'none',
    charset: 'utf8',
    // Otherwise a symlinked node_modules puts the link target's path in every module comment.
    preserveSymlinks: true,
    metafile: true,
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  };
}
