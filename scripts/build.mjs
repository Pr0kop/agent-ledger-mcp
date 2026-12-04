import { rm } from 'node:fs/promises';
import { build } from 'esbuild';
import { options } from './esbuild-options.mjs';

const OUT = 'dist';

await rm(OUT, { recursive: true, force: true });
await build(options(OUT));
