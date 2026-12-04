import type { TOOL_NAMES } from '../src/tools/register.js';
import type { LabelMode } from '../src/types.js';
import type { FixtureSpec } from './generator.js';

export interface GoldenCall {
  tool: (typeof TOOL_NAMES)[number];
  args: Record<string, unknown>;
  /** Matched with toMatchObject against the structured result. */
  expect?: Record<string, unknown>;
  /** The exact error text; the call must fail. */
  expectError?: string;
  /** Strings that must not occur anywhere in the JSON of the structured result. */
  absent?: string[];
}

export interface GoldenCase {
  name: string;
  fixture: FixtureSpec;
  labels?: LabelMode;
  sessionIdEnv?: string;
  calls: GoldenCall[];
}

export function defineCase(c: GoldenCase): GoldenCase {
  return c;
}
