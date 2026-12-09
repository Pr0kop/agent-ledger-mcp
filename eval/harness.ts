import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import seedPricing from '../pricing.json' with { type: 'json' };
import type { Config } from '../src/config.js';
import { createMemoryLogger } from '../src/log.js';
import type { TranscriptAdapter } from '../src/parser/adapter.js';
import { parsePricing } from '../src/pricing.js';
import { createServer } from '../src/server.js';
import type { LabelMode } from '../src/types.js';
import { VERSION } from '../src/version.js';
import { writeFixture, type FixtureResult, type FixtureSpec } from './generator.js';
import evalPricing from './pricing.eval.json' with { type: 'json' };

export interface Harness {
  call(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; structured: Record<string, unknown> | undefined }>;
  listTools(): Promise<{ name: string; inputSchema: unknown; outputSchema?: unknown; annotations?: unknown }[]>;
  logs: string[];
  fixture: FixtureResult;
  dirs: { root: string; claudeDir: string; configDir: string; cacheDir: string };
  close(): Promise<void>;
}

/**
 * Writes the fixture under a fresh temp dir and connects a client to an in-process server that
 * reads only that dir: fixed salt, eval prices by default, memory logger, disk cache.
 */
export async function startHarness(
  spec: FixtureSpec,
  o: {
    labels?: LabelMode;
    sessionIdEnv?: string | null;
    cwd?: string;
    pricing?: 'eval' | 'seed';
    adapter?: TranscriptAdapter;
    configPatch?: Partial<Config>;
  } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'agent-ledger-harness-'));
  try {
    const fixture = await writeFixture(root, spec);
    const configDir = join(root, 'config');
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await writeFile(join(configDir, 'salt'), `${Buffer.alloc(32, 1).toString('hex')}\n`, { mode: 0o600 });
    const config: Config = {
      claudeDir: fixture.claudeDir,
      configDir,
      cacheDir: join(root, 'cache'),
      labels: o.labels ?? 'basic',
      labelsInvalid: false,
      pricingOverridePath: join(configDir, 'pricing.json'),
      sessionIdEnv: o.sessionIdEnv ?? null,
      cwd: o.cwd ?? '/nonexistent',
      relativePathsIgnored: 0,
      ...o.configPatch,
    };
    const logger = createMemoryLogger();
    const server = await createServer({
      config,
      logger,
      pricingBase: parsePricing(o.pricing === 'seed' ? seedPricing : evalPricing),
      adapter: o.adapter,
      store: 'disk',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'agent-ledger-harness', version: VERSION });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    // Listing once makes the client check every structured result against its output schema.
    await client.listTools();

    return {
      async call(tool, args) {
        const res = await client.callTool({ name: tool, arguments: args });
        const content = Array.isArray(res.content) ? (res.content as unknown[]) : [];
        const first = content[0] as { type?: unknown; text?: unknown } | undefined;
        return {
          isError: res.isError === true,
          text: first?.type === 'text' && typeof first.text === 'string' ? first.text : '',
          structured: res.structuredContent as Record<string, unknown> | undefined,
        };
      },
      async listTools() {
        const { tools } = await client.listTools();
        return tools.map(({ name, inputSchema, outputSchema, annotations }) => ({ name, inputSchema, outputSchema, annotations }));
      },
      logs: logger.lines,
      fixture,
      dirs: { root, claudeDir: config.claudeDir, configDir: config.configDir, cacheDir: config.cacheDir },
      async close() {
        try {
          await client.close();
          await server.close();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
