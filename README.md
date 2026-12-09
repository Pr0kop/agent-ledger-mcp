# agent-ledger

A local MCP server that reports the cost, cache efficiency and loops of your Claude Code sessions, and compares groups of sessions before and after a change. It computes everything from the transcripts Claude Code already keeps on disk and returns numbers only: no prompt text, code, paths or tool output.

It runs over stdio, makes no network requests and calls no model. It ships as a Claude Code plugin with a `cost-review` skill.

## What it answers

- What did this session cost, split by model, main agent and each subagent?
- What did a branch, a project or a date range cost?
- How well did prompt caching work: hit rate, and how much of the cost went to cache writes?
- Did the agent loop: the same call repeated, the same error repeated, a streak of failing calls, and what did that waste?
- Did a prompt, skill or configuration change lower cost, comparing sessions before and after it?
- Do the computed costs agree with the figure Claude Code records itself?

## Privacy

### What leaves the server

Tool results contain only numbers, ISO timestamps, fixed enum values, model names, tool names, subagent types and ids, session ids, 12-character fingerprints, project and branch labels (see label modes below), the session title in `full` mode only, and fixed warning sentences. They never contain prompt text, code, file paths, commands, tool output, or the free-text description stored with a subagent.

Error results are fixed sentences that say what to do next. Besides the `window` and `min_repeats` numbers you passed, the only input they repeat is the session id you passed (lowercased, control characters removed, at most 64 characters); the MCP SDK's own checks also repeat an unknown tool name or the name of an invalid parameter. For an ambiguous prefix they list the first 8 characters of up to five matching session ids, and `compare_sessions` names the full id of a session given on both sides.

Model names, tool names and subagent types read from transcripts must match a strict character pattern or are replaced by `(other)`; branch and project folder names with control, format or line separator characters (or longer than 200 characters) are shown as `(other)` too, and a transcript whose file name is not a plain id is skipped. Fingerprints are HMAC-SHA256 values keyed by a local random salt and cut to 12 hex characters, so a short input such as `ls` cannot be guessed from a fingerprint without the salt.

Logs go to stderr and hold an event name plus numeric or boolean fields. They never hold an error message, a path or any string from a transcript.

### Label modes

`AGENT_LEDGER_LABELS` controls how projects and branches appear in results:

| Mode | Project | Branch | Title |
|---|---|---|---|
| `basic` (default) | last folder of the session's first working directory | git branch name | not included |
| `none` | `p-` plus a fingerprint | `b-` plus a fingerprint | not included |
| `full` | as `basic` | as `basic` | the title Claude Code generated for the session, whitespace collapsed, at most 80 characters |

The value is case-insensitive. An unknown value falls back to `none` and logs `invalid_labels_setting`. The `project` and `branch` filters of `list_sessions` accept either the plain name or the label shown in the current mode. That holds in `none` mode too, so a filter with a guessed name confirms whether such a project or branch exists. `none` hides project names, branch names and titles only: tool names, subagent types and model names stay visible in every mode. Titles are read from the transcript when a result is built and are never written to the cache.

A project is identified by that last folder name alone: two working directories whose last folder has the same name (two folders called `api`, say) are one project in labels, filters and totals.

### What is read

The server reads from four places:

- **The Claude Code directory**, and in it only `projects/<project>/<session>.jsonl` for main transcripts and `projects/<project>/<session>/subagents/agent-*.jsonl` plus the matching `.meta.json` for subagents. It never lists or opens the `tool-results/` folders next to them. From a subagent's `.meta.json` it keeps only the agent type, model and spawn depth.
- **Its own salt** and **its own cache**, described below.
- **The pricing override file**, if one exists: the file named by `AGENT_LEDGER_PRICING` (any path you choose), else `<config dir>/pricing.json`. See [Pricing](#pricing).

### What is written

The server writes two things and nothing else, plus a short-lived temp file during each cache write:

- **Salt**: `<config dir>/salt`, 32 random bytes as hex, created on first start with file mode 0600; a config directory created for it gets mode 0700, while an existing one and its parents keep their modes. When the file system cannot set the mode of a file or directory just created, `mode_not_set` is logged and creation goes on. An existing valid salt is only read, so a read-only config directory works once it holds one. The file is written complete under a temp name and then linked into place, so a second process starting at the same moment reads the same salt; a process killed during that step can leave `salt.<pid>.<random>.tmp` behind, which can be deleted. It keys every fingerprint and cache key. Deleting it changes every fingerprint and every `none` label, and the cache is rebuilt. A damaged salt file is replaced and `salt_replaced` is logged.
- **Cache**: `<cache dir>/summaries-v1.json`, file mode 0600 (a cache directory created for it gets mode 0700; an existing one keeps its mode, so a shared directory named by a variable is not changed). It holds one summary per transcript file, keyed by an HMAC of the file path (the path itself is not stored) and checked against the file's size and modification time; a changed file is parsed again, and after a load that found transcripts, entries no transcript used are dropped. A load that found none (a missing or empty `projects/`) keeps every entry. The keys do not record which Claude directory a file came from, so two Claude directories that share one cache dir drop each other's entries whenever both have transcripts; give each its own `AGENT_LEDGER_CACHE_DIR`. Every entry is checked field by field when the cache is read: an entry that does not match the current shape is dropped and its file parsed again. A cache file of another format, salt or parser version, or one that cannot be read, is discarded and `cache_reset` is logged; so is a cache that still makes a load fail, which is then rebuilt once from the transcripts. A summary holds token, web search and line counts, timestamps, turn durations, message and tool call ids, fingerprints, model and tool names, speed values, tool error, sidechain and truncated-last-line flags, Claude Code's reported cost per model with its token counts, record type names, usage key, usage iteration type and missing field names, the causes of incomplete usage, the Claude Code version, the project folder name and branch names. The file also records its format, the parser version and a salt id (the first 8 hex characters of the salt's SHA-256). It never holds full paths, titles, prompt text, code or tool output. Each write goes to a temp file `summaries-v1.json.<pid>.<random>.tmp` in the same directory, which is then renamed over the cache file; a process killed between the two steps can leave that temp file behind, and the next start removes such files once they are older than 10 minutes. The cache does not depend on the label mode, and the cache file and any such temp file can be deleted at any time.

## Install

Requirements: Claude Code and Node.js 22 or later on your `PATH`. The server is a prebuilt bundle in `dist/`, so there is nothing to install with npm.

From GitHub:

```
/plugin marketplace add <owner>/agent-ledger-mcp
/plugin install agent-ledger@agent-ledger
```

From a local clone, add the marketplace by path instead:

```
/plugin marketplace add /path/to/agent-ledger-mcp
/plugin install agent-ledger@agent-ledger
```

Then ask something like "what did this session cost?". The `cost-review` skill picks the right tool and formats a short review.

Uninstalling the plugin leaves its config dir (the salt) and cache dir behind, by default `~/.config/agent-ledger` and `~/.cache/agent-ledger` (see [Configuration](#configuration)). Both can be deleted.

## Tools

| Tool | Parameters | Returns |
|---|---|---|
| `list_sessions` | `project`, `branch`, `since`, `until` (all optional); `sort_by`: `cost`, `start` or `duration`, default `start`; `limit`: 1 to 100, default 20; `cursor` | `rows`, one per session: id, project, branch, branch count, start, wall and active minutes, models, `cost_usd`, `cost_complete`, `coverage_status`, subagent count, loop finding count (default `detect_loops` settings), plus `branch_cost_usd` when filtered by branch and `title` in `full` mode. A row always describes the whole session, also under a `branch` filter: its `cost_usd`, `cost_complete`, `coverage_status`, `loop_findings` and `branch_count` count every branch, and only `branch_cost_usd` is limited to the filtered branch (`session_cost` gives the cause of a row's `cost_complete: false`). `branch_count` counts named branches only, so responses recorded without a branch do not raise it; compare `branch_cost_usd` with `cost_usd` to see whether a session spent outside the branch. `totals` for the whole matched set: session count, `cost_usd`, `cost_complete`, `unpriced_models`, tokens by category, cache hit rate, subagent share. `next_cursor`, `truncated_by_size`. |
| `session_cost` | `session_id`; `include_subagents`: default true | Project, branch and branch count, start, end, wall and active minutes, human turns, `cost_usd`, `cost_complete`, `unpriced_models`, tokens by category, one row per model, the main agent and up to 20 subagents by cost (id, type, model, spawn depth, responses, cost, share) with a rollup of the rest, cache metrics, the top 10 tools with call and error counts, compactions, `reconciliation`, `shared_responses`, `resolved`, and `title` in `full` mode. |
| `detect_loops` | `session_id`; `min_repeats`: 2 to 50, default 3; `window`: 2 to 200 tool calls, default 15, at least `min_repeats`; `include_subagents`: default true; `cursor` | `findings` (rule, tool, fingerprint, count, first and last position, transcript, `wasted_usd`; 50 per page), `findings_total`, `wasted_usd_total`, `calls_analysed`, `cost_complete`, `unpriced_models`, the parameters used, `next_cursor`, `truncated_by_size`. |
| `compare_sessions` | `a_session_ids`, `b_session_ids`: 1 to 20 ids each, a session on one side only | Per side: the session ids and the mean, median, min and max of cost, responses, tool calls, cache hit rate, subagent share and loop findings. `delta` per metric: `mean_abs` and `median_abs` (b minus a) and `mean_pct` (the change of the mean as a fraction of a's mean). `caveat`, `cost_complete`, `unpriced_models`, `resolved`. |

Every result also carries `cost_basis` and `warnings`.

**Session ids.** Pass a full session id, a unique prefix of 6 or more characters (case-insensitive), or `"current"`. A full id matches in any case; if two ids differ only in case, pass the exact one. `"current"` resolves to the session named by `CLAUDE_CODE_SESSION_ID` when that variable is set and names a known session, otherwise to the most recently modified main transcript of the project that matches the server's working directory. Results that resolved `"current"` say so in `resolved` (`method` is `env` or `latest_in_project`). Claude Code passes that variable once, when it starts the server, so after `/clear` or `/resume` it can name an earlier session: when another session of the project has later activity (that, or a second session running in the same project), the result adds a neutral warning that says so and asks for an explicit session id if a different session is meant. The skill tells the agent to ask the user rather than switch sessions on its own.

**Dates.** `since` and `until` take a date such as `2026-12-01` or a date and time with a zone such as `2026-12-01T10:00:00Z`, and filter on the session start. `since` is inclusive and `until` exclusive; a date-only value is a UTC day, and a date-only `until` includes that whole day.

**Loop rules.** Each transcript (main and every subagent) is analysed on its own, as the sequence of its tool calls; positions are 0-based indexes in that sequence.

- R1: the same call (same tool and input, by fingerprint) `min_repeats` or more times within `window` calls.
- R2: the same error (by fingerprint of its normalized text) `min_repeats` or more times within `window` calls.
- R3: four or more failing calls of one tool in a row. Its `fingerprint` is null.

Rules apply in the order R1, R3, R2, and a call belongs to at most one finding. A call's cost is its response's cost divided by the number of tool calls in that response, and `wasted_usd` is the cost of every call in the finding after the first.

**Paging and size.** List results are paged to stay under 8 KB of JSON. Pass `next_cursor` back as `cursor` to get the next page; a cursor belongs to its query, and changing any parameter except `limit` invalidates it. When the size limit cuts a page short, `truncated_by_size` is true and `next_cursor` continues at the first item left out. `session_cost` and `compare_sessions` are not paged: a result over the limit lists fewer subagents (counted in `subagents_other` instead) and then fewer `top_tools`, or fewer `session_ids` per side (`sessions` keeps the count), and ends with a warning that says so.

**Errors** come back as tool results with `isError: true` and a sentence that says what to do next.

## Reading the numbers

**Cost basis.** Every result carries `cost_basis: "API-equivalent cost at list prices (USD); subscription plans are billed differently"`. Each response is priced from its token counts by category with the prices of its model, its speed and its prompt-size tier. A response that appears in several transcripts (a resumed or forked session) is counted once, in the transcript whose first record is earliest; for the other session, `session_cost` reports it in `shared_responses` and a warning. Placeholder responses Claude Code marks with the model `<synthetic>` are not counted.

**Rounding.** `cost_usd` and every other `*_usd` value have 6 decimals; ratios (hit rate, shares, coverage, `mean_pct`) have 4; minutes have 1.

**`cost_complete` and `unpriced_models`.** `cost_complete` is false when some cost could not be computed. The totals are then the priced part only, never a guess. Causes:

- The model has no entry in the pricing table (a trailing date such as `-20261115` is ignored when looking it up).
- The model's entry has no price for a token category the response used.
- The response ran in fast mode and the model has no `fast` prices, or ran at any other non-standard speed (never priced): it is listed as `"<model> (<speed>)"`, for example `"<model> (fast)"`.
- The response has no usage at all: it is excluded and a warning gives the count.
- The response made web search requests and no `web_search_per_1000` price is set: a warning gives the count.
- The response's usage may not cover everything billed for it. It is then priced from its usage as usual, and a warning per cause gives the count and says that the cost is a lower bound. The causes: `usage.iterations` lists more than one billed attempt or step (a compaction or a refusal fallback), lists a type other than `message`, or lists a single entry whose token counts differ from the usage; `usage.inference_geo` is a value other than `global` (regional inference carries a price premium that is not applied); `usage.cache_creation` holds tokens in a cache tier other than 5 minutes and 1 hour (they are priced as 5 minute writes); or a token or web search count is present but not a whole number from 0 to 1,000,000,000 (a rejected usage count is left out of the price, so the figure is a lower bound).

`unpriced_models` lists the models (and model plus speed) behind the first three causes. Their tokens still count in the token totals. In `detect_loops`, `cost_complete` and `unpriced_models` cover only the repeated calls counted in `wasted_usd` (each finding's calls after the first): a repeated call whose response is unpriced, has no usage or has unpriced web search adds nothing to `wasted_usd` and makes it incomplete, and one whose usage is a lower bound adds its share and makes it incomplete. Its `warnings` are the same cost warnings as in the other tools, for every response of the analysed transcripts.

**Coverage.** Claude Code writes its own running cost into the transcript. When it is there, the server compares it with the computed cost of the main agent plus every subagent (also when `include_subagents` is false): `coverage = computed / reported`, rounded to 4 decimals and then classified:

| Status | Coverage | Meaning |
|---|---|---|
| `ok` | 0.9 to 1.01 | the two figures agree |
| `partial` | below 0.9 | background calls do not appear in the transcript, or responses shared with an earlier session are counted there; the warning adds a clause for each other cause that applies: some responses of this result are unpriced or not counted (see `unpriced_models` and `warnings`), some are priced as a lower bound (see `warnings`), or, with `include_subagents: false`, some subagent responses the result leaves out are unpriced, not counted or a lower bound (the reconciliation always counts them) |
| `mismatch` | above 1.01 | the session was probably resumed or forked |
| `none` | no figure | Claude Code recorded no cost for the session (`reconciliation` is null) |

Web searches made by Claude Code are billed and counted in its reported cost (under a Haiku model) but do not appear in the transcript, so a session with web searches reconciles slightly below 1.

`session_cost` shows the full `reconciliation` block (`computed_usd`, `reported_usd`, `coverage`, `status`); `list_sessions` shows `coverage_status` per row. `cost_usd` is always the computed value; Claude Code's own figure appears only as `reported_usd`.

**Cache.** `hit_rate` is `cache_read / (input + cache_read + cache_write_5m + cache_write_1h)`. `write_cost_share` is the share of the cost spent on cache writes. When a transcript does not split cache writes into 5 minute and 1 hour writes, all of them count as 5 minute writes.

**Caveat.** `compare_sessions` returns `caveat: "one run per side proves little: agent runs are non-deterministic"` when either side has fewer than 3 sessions, and null otherwise.

## Configuration

All settings are environment variables of the server process, read once at start. An empty value counts as unset. The path variables (every variable below except `AGENT_LEDGER_LABELS` and `CLAUDE_CODE_SESSION_ID`) must hold absolute paths: a relative value would depend on the directory the server was started in, so it also counts as unset, and the server and the doctor log `relative_path_ignored` with the number of such variables. An absolute directory value is normalized first (`.`, `..` and repeated slashes are resolved as text); `AGENT_LEDGER_PRICING` names a file that is only read and is used as given, so `..` after a symbolic link goes up from the link's target, as the file system reads it.

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_LEDGER_CLAUDE_DIR` | `CLAUDE_CONFIG_DIR`, else `~/.claude` | Claude Code directory to read; transcripts are under its `projects/` |
| `CLAUDE_CONFIG_DIR` | unset | Claude Code's own setting for a relocated config directory; used when `AGENT_LEDGER_CLAUDE_DIR` is unset |
| `AGENT_LEDGER_LABELS` | `basic` | label mode: `basic`, `none` or `full`; an unknown value means `none` |
| `AGENT_LEDGER_PRICING` | `<config dir>/pricing.json` | pricing override file |
| `AGENT_LEDGER_CONFIG_DIR` | `$XDG_CONFIG_HOME/agent-ledger`, else `~/.config/agent-ledger` | config dir: holds the salt and the default override file |
| `AGENT_LEDGER_CACHE_DIR` | `$XDG_CACHE_HOME/agent-ledger`, else `~/.cache/agent-ledger` | cache dir |
| `XDG_CONFIG_HOME` | `~/.config` | base of the default config dir |
| `XDG_CACHE_HOME` | `~/.cache` | base of the default cache dir |
| `CLAUDE_CODE_SESSION_ID` | unset | when set to a known session id, `"current"` resolves to it (`method: "env"`) |

When no transcripts are found, `list_sessions` returns empty rows, zero totals and a warning that names `AGENT_LEDGER_CLAUDE_DIR`.

## Pricing

Prices live in `pricing.json` at the repository root and are bundled into `dist/` at build time. The file has:

- `as_of`: the date the prices were taken, and `source`: where they were taken from.
- `models`: one entry per model id, with prices in USD per million tokens for `input`, `output`, `cache_read`, `cache_write_5m` and `cache_write_1h`, and `verified`. `verified: true` means the prices were checked against the source. For a model with `verified: false`, every tool adds the warning `prices for <model> are unverified`.
- Optional per model: `fast` (a full price set for fast mode), `tiers` (a list of `above_prompt_tokens` plus the prices that change when a response's prompt, meaning input plus cache reads plus cache writes, is larger than that; the largest matching tier wins, and a price the tier does not list comes from the model's base prices) and `web_search_per_1000` (USD per 1000 web search requests, also allowed at the top level for all models).

The bundled table prices web search at 10 USD per 1000 requests for every model (top-level `web_search_per_1000`). It has no `fast` prices, so fast-mode responses stay unpriced until you add them.

**Override.** To change prices without rebuilding, put a JSON file at `AGENT_LEDGER_PRICING` or `<config dir>/pricing.json`. It has the same shape with every field optional: each model's fields are merged over the bundled entry (a `fast` set or a `tiers` list replaces the bundled one as a whole), a model that is not in the bundled table starts as `verified: false` unless you set it, and a top-level `web_search_per_1000` replaces the bundled one. `as_of` and `source` are accepted and ignored. Invalid JSON, unknown keys or negative prices make the file invalid: it is then ignored, `pricing_override_invalid` is logged, and every tool warns that the override was ignored. The file is read once at server start. An example with placeholder numbers:

```json
{
  "models": {
    "example-model": {
      "verified": true,
      "input": 1.5,
      "output": 7.5,
      "cache_read": 0.15,
      "cache_write_5m": 1.875,
      "cache_write_1h": 3,
      "tiers": [{ "above_prompt_tokens": 200000, "input": 3, "output": 15 }]
    }
  },
  "web_search_per_1000": 10
}
```

**Verify with doctor.** `node dist/cli.js doctor` checks your pricing against the costs Claude Code recorded (see `price_check` below). A ratio of 1 means the prices match.

## Doctor

```
node dist/cli.js doctor
node dist/cli.js doctor --json
```

Run it from the directory that holds `dist/cli.js`, with the same environment variables as the server: your clone of this repository, or the installed plugin, which Claude Code keeps under `~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/` by default. It reads every transcript like the server does (and writes the same salt and cache) and prints only counts and the names they belong to (record types, models, Claude Code versions): no paths, titles or transcript text. Use it when numbers look wrong or after a Claude Code update; it is the early warning for a change in the transcript format.

Output with synthetic values (shortened):

```
version 0.1.0
projects 2
main_transcripts 10
subagent_transcripts 4
unreadable 0
projects_dir_missing false
duplicate_session_ids 0
lines 5000
malformed 0
truncated_last 1
claude_code_version 2.1.0 14
record_type assistant 2000
record_type brand-new-type 3
record_type user 1800
unknown_record_type brand-new-type 3
usage_mismatch_lines 0
sessions 10
with_cost_state 9
reconciliation_ok 8
reconciliation_partial 1
reconciliation_mismatch 0
coverage_min 0.85
coverage_median 0.98
coverage_max 1
price_check claude-opus-5-5 known=true verified=true sessions=9 ratio=1 note=n/a
price_check example-model known=false verified=n/a sessions=1 ratio=n/a note=unknown model
unpriced_in_transcripts example-model 4
```

What to look at:

- `unreadable`, `malformed`, `truncated_last`: files skipped and lines that could not be parsed. One truncated last line is normal for a session that is still running.
- `unknown_record_type`, `missing_field`, `unknown_usage_key`: signs that Claude Code changed its transcript format. A token or web search count that is not a whole number from 0 to 1,000,000,000 is left out of the price. A rejected count, or a missing input, output, cache read or cache creation count, also shows under `missing_field`, except a rejected 5 minute or 1 hour cache write count, which shows as `usage.cache_creation.split` only when the split then disagrees with the total. A count that is present but rejected (not absent or null) also counts under `usage_incomplete` as `usage_count_invalid`, and the tools report the cost as a lower bound.
- `usage_mismatch_lines`: lines whose usage differs from the first line of the same response (the first one is used).
- `iteration_type`: the types of the entries of `usage.iterations`, counted per response. One `message` entry per response is the usual shape.
- `usage_incomplete`: per model, the responses whose cost is a lower bound, by cause: `iterations_multi`, `iterations_other_type`, `iterations_mismatch`, `geo_non_global`, `cache_tier_unknown` and `usage_count_invalid` (see [Reading the numbers](#reading-the-numbers)).
- `reconciliation_*` and `coverage_*`: how many sessions with a Claude Code cost figure are `ok`, `partial` or `mismatch`, and the coverage range.
- `price_check`: per model, the cost computed from Claude Code's own token and web search counts with your pricing table, divided by Claude Code's reported cost for that model. Tiered models are checked with their base prices, and their note reads `tiered: base prices used; <n> responses above a tier threshold; ratio with their tier surcharge <ratio>`: `<n>` counts the model's transcript responses at standard speed whose prompt is above a tier threshold, in sessions whose Claude Code cost names the model, and the second ratio adds what their tier prices add over the base prices, per token category, to the computed cost, so with a correct table it is near 1 when `ratio` is below 1. Other notes are `unknown model`, `missing price for <category>`, `missing price for web search` and `no reported cost`. A note also gives the number of the model's transcript responses at a non-standard speed or with a non-global inference geo: Claude Code's cost may include their premiums, which the check prices at standard rates, so the ratio can then be below 1 with a correct table.
- `unpriced_in_transcripts`: responses that could not be priced, per model.

Exit code 0 means the report was printed, 2 a usage error and 1 a failure, reported as a fixed sentence without details.

## Other MCP clients

Any MCP client that can start a stdio server can run the bundle. Point it at `dist/server.js` of a clone with an absolute path, and set configuration in the server's environment:

```json
{
  "mcpServers": {
    "agent-ledger": {
      "command": "node",
      "args": ["/absolute/path/dist/server.js"],
      "env": { "AGENT_LEDGER_LABELS": "none" }
    }
  }
}
```

Outside Claude Code, `"current"` resolves only when `CLAUDE_CODE_SESSION_ID` is set or the server's working directory is a project Claude Code has sessions for; pass explicit session ids otherwise. This version is tested only in Claude Code.

## Development

```
npm ci
npm run check
```

| Script | What it does |
|---|---|
| `npm run typecheck` | TypeScript in strict mode, no output |
| `npm run lint` | ESLint |
| `npm test` | unit tests in `test/` |
| `npm run eval` | golden cases and the privacy canary test in `eval/` |
| `npm run build` | bundles `src/bin/server.ts` and `src/bin/cli.ts` into `dist/` with esbuild and writes `dist/THIRD_PARTY_NOTICES.txt`; it builds in `.cache/` and replaces `dist/` only when the build succeeded |
| `npm run check:dist` | rebuilds into `.cache/dist-check/` and compares every file byte for byte with `dist/`, the notices included; prints `dist is fresh` or names the stale file |
| `npm run check` | typecheck, lint, test, eval and check:dist |

**Synthetic fixtures only.** Tests and evals generate transcripts with a seeded generator (`eval/generator.ts`) under the system temp directory. The test setup points `HOME`, the XDG base directories and the Claude Code directory at a fresh temp directory and clears the other variables above, so no test reads real transcripts. Keep it that way: never add a real transcript as a fixture.

**Eval gate.** `npm run eval` runs the golden cases in `eval/cases/` through an in-memory MCP client, priced with the frozen `eval/pricing.eval.json` so that a price update in `pricing.json` does not move them. The privacy test plants canary strings (prompts, tool input and output, error text, assistant text and thinking, paths, subagent descriptions) in the fixtures and fails if any of them reaches a result in any label mode, the cache, the logs or the doctor output. It also checks that titles appear only in `full` mode and that `none` mode shows no project or branch name.

**Dist freshness.** `dist/` is committed so the plugin runs without a build step. After any change in `src/` or `pricing.json`, run `npm run build`; `npm run check:dist` fails when the committed bundle differs from the source.

CI runs `npm ci --ignore-scripts`, typecheck, lint, test, eval and check:dist on Node 22 and 24 for every push to `main` and every pull request; each Node version reports its own result, and the actions are pinned to commit hashes. The doctor never runs in CI.

## License

MIT. See [LICENSE](LICENSE).

The bundles in `dist/` include third-party packages under the MIT, ISC and BSD-3-Clause licenses; `dist/THIRD_PARTY_NOTICES.txt` lists each package with its version and license text.
