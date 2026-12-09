// Strings read from disk must match these or are dropped or stored as OTHER: no free text is kept.

/** Message, tool use, session and subagent ids. */
export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Model ids (`<synthetic>` and `claude-sonnet-5-5 (fast)` pass). */
export const SAFE_MODEL = /^[A-Za-z0-9_.:()<> -]{1,60}$/;
export const SAFE_TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
export const SAFE_AGENT_TYPE = /^[A-Za-z0-9_.:-]{1,64}$/;
export const OTHER = '(other)';
