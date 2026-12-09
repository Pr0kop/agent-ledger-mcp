---
name: cost-review
description: Use when the user asks what a Claude Code session, branch or project cost, where the tokens or money went, whether the agent looped or kept repeating failing calls, or whether a workflow change lowered cost. Uses the agent-ledger MCP tools.
---

# Cost review with agent-ledger

## Pick the tool

- This session: `session_cost` with `session_id: "current"`. `resolved.method` says how it was found: `env` (from `CLAUDE_CODE_SESSION_ID`) or `latest_in_project` (the newest session of this working directory). The `env` id is read when the server starts, so after `/clear` or `/resume` it can name an earlier session, and a second session running in the same project also counts as later activity. When the warning about later activity appears, tell the user and ask which session they mean: do not switch to another session on your own.
- An earlier session: `session_cost` with its id or a unique prefix of 6 or more characters. Find ids with `list_sessions`.
- A branch, a project or a date range: `list_sessions` with `branch`, `project`, `since` or `until`. `totals` answers "what did it cost". With `branch`, totals count only the responses on that branch and each row adds `branch_cost_usd`; every other row field (`cost_usd`, `cost_complete`, `coverage_status`, `loop_findings`) still describes the whole session. A project is the last folder name of the working directory, so two folders with the same name count as one project.
- Loops and repeated failing calls: `detect_loops`. R1 is the same call repeated, R2 the same error repeated, R3 four or more failing calls of one tool in a row. `wasted_usd` is the cost of the repeats after the first call.
- Before and after a workflow change: `compare_sessions` with `a_session_ids` (before) and `b_session_ids` (after), 1 to 20 ids each.
- `list_sessions` and `detect_loops` page their results: pass `next_cursor` back as `cursor`.

## Read the numbers

- `cost_basis`: every cost is an API-equivalent cost at list prices, not what a subscription bills. Say so whenever you quote a cost.
- `cost_complete: false`: `cost_usd` is a lower bound, because some responses could not be priced or carry incomplete usage. Name the entries of `unpriced_models` and do not present the total as final.
- Quote every entry of `warnings` in every answer from these tools, also outside a review.
- When `cost_complete` is false and `unpriced_models` is empty, `warnings` gives the cause (responses without usage, unpriced web search, or usage that makes the cost a lower bound). In `detect_loops`, `cost_complete` covers only the repeated calls, while its `warnings` cover every response of the analysed transcripts. A warning that prices for a model are unverified means its figures may be off.
- `reconciliation` (session_cost) and `coverage_status` (list_sessions) compare the computed cost with Claude Code's own figure:
  - `ok`: coverage 0.9 to 1.01, the two agree.
  - `partial`: below 0.9. Background calls do not appear in the transcript, or responses were counted in an earlier session. The warning also says when some responses are unpriced or not counted (see `unpriced_models`), priced as a lower bound, or, with `include_subagents: false`, in subagents the result leaves out (call again with `include_subagents: true`).
  - `mismatch`: above 1.01. The session was probably resumed or forked.
  - `none`: Claude Code recorded no cost for the session, so there is nothing to check against.
- `caveat` (compare_sessions): a side has fewer than 3 sessions, and one run per side proves little because agent runs are non-deterministic. Repeat the caveat and suggest more runs before calling a change a win.

## Review template

Answer in five lines:

1. Total: `cost_usd` with the cost basis, and whether `cost_complete` is true (name any unpriced models).
2. Biggest spenders: the costliest model in `models` and the costliest subagent with its `share`.
3. Cache: `cache.hit_rate` and the write share `cache.write_cost_share`.
4. Waste: `detect_loops` findings by rule and tool, with `wasted_usd_total`.
5. One suggestion that follows from the numbers above.

After the five lines, quote the warnings.

For a branch or project, take lines 1 to 3 from `list_sessions` instead: `totals.cost_usd` and `totals.cost_complete`, `totals.cache_hit_rate` and `totals.subagent_share`. Then call `session_cost` on the costliest rows (`sort_by: "cost"`) for the model and cache-write detail and for the cause of a row's `cost_complete: false`, and `detect_loops` on rows whose `loop_findings` is above 0. Both cover the whole session: under a `branch` filter, when a row's `branch_cost_usd` is below its `cost_usd`, say that the detail includes spending outside the branch (`branch_count` misses responses recorded without a branch, so do not rely on it).
