export const ENTRIES = { server: 'src/bin/server.ts', cli: 'src/bin/cli.ts' };

export function options(outdir) {
  return {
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
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  };
}
