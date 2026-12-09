import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

describe('MCP SDK smoke test', () => {
  let client: Client | undefined;
  let server: McpServer | undefined;

  beforeAll(async () => {
    server = new McpServer({ name: 'smoke', version: '0.0.0' });
    server.registerTool(
      'double',
      {
        description: 'd',
        inputSchema: { n: z.number().int() },
        outputSchema: { doubled: z.number() },
      },
      ({ n }) => ({
        content: [{ type: 'text', text: JSON.stringify({ doubled: n * 2 }) }],
        structuredContent: { doubled: n * 2 },
      }),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'smoke-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  // Guarded: when beforeAll failed, its own error is the one to see.
  afterAll(async () => {
    await client?.close();
    await server?.close();
  });

  it('returns structuredContent through InMemoryTransport', async () => {
    const res = await client!.callTool({ name: 'double', arguments: { n: 21 } });
    expect(res.structuredContent).toEqual({ doubled: 42 });
    expect(res.isError).toBeFalsy();
  });

  it('returns isError for arguments that fail the zod schema', async () => {
    const res = await client!.callTool({ name: 'double', arguments: { n: 'x' } });
    expect(res.isError).toBe(true);
  });
});
