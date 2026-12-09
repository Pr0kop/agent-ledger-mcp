import type { Fingerprinter } from '../fingerprint.js';
import type { FileSummary } from '../types.js';

export interface TranscriptAdapter {
  readonly name: string;
  readonly version: number; // PARSER_VERSION; part of the cache key
  parseFile(path: string, fp: Fingerprinter): Promise<FileSummary>;
  /** The last ai-title, whitespace collapsed, at most 80 characters. */
  readTitle(path: string): Promise<string | null>;
}
