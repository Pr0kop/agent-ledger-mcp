# agent-ledger

Local MCP server (stdio, TypeScript, Node 22+) that reports Claude Code session cost, cache use and tool-call loops from the transcripts on disk. User docs: README.md.

## Commands

- `npm ci`
- `npm run check`: typecheck, lint, tests, eval and bundle freshness. Run it before every commit.
- `npm run build`: rebuilds `dist/`. The bundle is committed and CI fails when it is stale.

## Rules

- Message and tool content never leaves the parser. Outputs, the cache and logs carry counts, prices, models, ids and salted fingerprints only. The privacy canaries in `eval/privacy.test.ts` must stay green.
- Tests and the eval use synthetic transcripts from `eval/generator.ts`. When you run the server or `dist/cli.js` by hand, point `AGENT_LEDGER_CLAUDE_DIR`, `AGENT_LEDGER_CONFIG_DIR` and `AGENT_LEDGER_CACHE_DIR` at temporary directories instead of your real `~/.claude`.
- Prices live in `pricing.json`. Change them only from the source it names and update `as_of`.
- Tool results have a hard size cap. A new output field needs a size guard test in `test/tools-fit.test.ts`.
- A change to how cost is counted needs a golden case in `eval/cases/` with expected values computed by hand.
- Keep comments to what the code cannot say.
