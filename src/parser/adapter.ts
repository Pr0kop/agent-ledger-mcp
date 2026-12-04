import type { Fingerprinter } from '../fingerprint.js';
import type { FileSummary } from '../types.js';

export interface TranscriptAdapter {
  readonly name: string; // 'claude-code'
  readonly version: number; // PARSER_VERSION; part of the cache key
  parseFile(path: string, fp: Fingerprinter): Promise<FileSummary>;
  /** Last ai-title of the file, whitespace collapsed, trimmed, at most 80 characters. */
  readTitle(path: string): Promise<string | null>;
}
