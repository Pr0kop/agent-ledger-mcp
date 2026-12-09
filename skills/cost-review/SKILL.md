---
name: cost-review
description: Use when the user asks what a Claude Code session, branch or project cost, where the tokens or money went, whether the agent looped or kept repeating failing calls, or whether a workflow change lowered cost. Uses the agent-ledger MCP tools.
---

# Cost review with agent-ledger

## Pick the tool

- This session: `session_cost` with `session_id: "current"`. `resolved.method` says how it was found: `env` (from `CLAUDE_CODE_SESSION_ID`) or `latest_in_project` (the newest session of this working directory).
- An earlier session: `session_cost` with its id or a unique prefix of 6 or more characters. Find ids with `list_sessions`.
- A branch, a project or a date range: `list_sessions` with `branch`, `project`, `since` or `until`. `totals` answers "what did it cost". With `branch`, totals count only the responses on that branch and each row adds `branch_cost_usd`.
- Loops and repeated failing calls: `detect_loops`. R1 is the same call repeated, R2 the same error repeated, R3 four or more failing calls of one tool in a row. `wasted_usd` is the cost of the repeats after the first call.
- Before and after a workflow change: `compare_sessions` with `a_session_ids` (before) and `b_session_ids` (after), 1 to 20 ids each.
- `list_sessions` and `detect_loops` page their results: pass `next_cursor` back as `cursor`.

## Read the numbers

- `cost_basis`: every cost is an API-equivalent cost at list prices, not what a subscription bills. Say so whenever you quote a cost.
- `cost_complete: false`: some responses could not be priced, so `cost_usd` is the priced part only. Name the entries of `unpriced_models` and do not present the total as final.
- Quote every entry of `warnings` in every answer from these tools, also outside a review.
- In `session_cost`, `list_sessions` and `compare_sessions`, when `cost_complete` is false and `unpriced_models` is empty, `warnings` gives the cause (responses without usage, unpriced web search). `detect_loops` gives no such warning: a repeated call from a response without usage makes it incomplete silently, so call `session_cost` on the same session for the counts. A warning that prices for a model are unverified means its figures may be off.
- `reconciliation` (session_cost) and `coverage_status` (list_sessions) compare the computed cost with Claude Code's own figure:
  - `ok`: coverage 0.9 to 1.01, the two agree.
  - `partial`: below 0.9. Background calls do not appear in the transcript, or responses were counted in an earlier session.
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

For a branch or project, take lines 1 to 3 from `list_sessions` instead: `totals.cost_usd` and `totals.cost_complete`, `totals.cache_hit_rate` and `totals.subagent_share`. Then call `session_cost` on the costliest rows (`sort_by: "cost"`) for the model and cache-write detail, and `detect_loops` on rows whose `loop_findings` is above 0. `session_cost` covers the whole session: for a row with `branch_count` above 1, say that its detail includes other branches.
