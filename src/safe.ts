// Patterns a string read from disk must match before it may be kept; a string that fails is
// dropped or stored as OTHER, so no free text reaches summaries, the cache or results.

/** Message, tool use, session and subagent ids. */
export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Model ids (`<synthetic>` and `claude-sonnet-5-5 (fast)` pass). */
export const SAFE_MODEL = /^[A-Za-z0-9_.:()<> -]{1,60}$/;
/** Tool names. */
export const SAFE_TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Subagent types from meta files. */
export const SAFE_AGENT_TYPE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** Stored in place of a string that fails its pattern. */
export const OTHER = '(other)';
