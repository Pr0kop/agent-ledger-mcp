import type { Metafile } from 'esbuild';

export const NOTICES_FILE: string;
export function thirdPartyNotices(metafile: Metafile, baseDir?: string): Promise<string>;
export function bundle(outdir: string): Promise<Metafile>;
export function buildInto(outDir: string, workDir: string, make?: (outdir: string) => Promise<unknown>): Promise<void>;
