import { join } from 'node:path';
import { buildInto } from './bundle.mjs';
import { ROOT } from './esbuild-options.mjs';

await buildInto(join(ROOT, 'dist'), join(ROOT, '.cache'));
