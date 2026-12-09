import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import seedPricing from '../pricing.json' with { type: 'json' };
import { createDiskStore } from './cache.js';
import type { Config } from './config.js';
import { createFingerprinter, loadOrCreateSalt } from './fingerprint.js';
import { createLedgerProvider, createMemoryStore } from './ledger.js';
import { createStderrLogger, type Logger } from './log.js';
import type { TranscriptAdapter } from './parser/adapter.js';
import { claudeCodeAdapter } from './parser/claude-code.js';
import { loadPricing, parsePricing, type PricingTable } from './pricing.js';
import { registerTools } from './tools/register.js';
import { VERSION } from './version.js';

export interface ServerDeps {
  config: Config;
  logger?: Logger;
  pricingBase?: PricingTable;
  adapter?: TranscriptAdapter;
  store?: 'disk' | 'memory';
}

const INSTRUCTIONS =
  'Reports cost, cache use and loops of Claude Code sessions from local transcripts, as API list-price equivalents. ' +
  'Call list_sessions to find sessions and totals, or session_cost with session_id "current" for the session you are in.';

export async function createServer(deps: ServerDeps): Promise<McpServer> {
  const { config } = deps;
  const logger = deps.logger ?? createStderrLogger();
  const adapter = deps.adapter ?? claudeCodeAdapter;
  if (config.relativePathsIgnored > 0) logger.event('relative_path_ignored', { count: config.relativePathsIgnored });
  const fp = createFingerprinter(await loadOrCreateSalt(config.configDir, logger));
  const pricing = await loadPricing(deps.pricingBase ?? parsePricing(seedPricing), config.pricingOverridePath);
  if (pricing.overrideInvalid) logger.event('pricing_override_invalid');
  if (config.labelsInvalid) logger.event('invalid_labels_setting');
  const store =
    deps.store === 'memory'
      ? createMemoryStore()
      : await createDiskStore({ cacheDir: config.cacheDir, fp, parser: adapter, logger });
  const ledger = createLedgerProvider({ claudeDir: config.claudeDir, fp, adapter, store, logger });

  const server = new McpServer({ name: 'agent-ledger', version: VERSION }, { instructions: INSTRUCTIONS });
  registerTools(server, {
    ledger,
    ctx: { pricing: pricing.table, labels: config.labels, fp, overrideInvalid: pricing.overrideInvalid },
    config,
    adapter,
    logger,
  });
  return server;
}
