import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { compareFixture } from '../eval/fixtures.js';
import { writeFixture } from '../eval/generator.js';
import { CACHE_FILE } from '../src/cache.js';
import type { ListSessionsResult } from '../src/report/list-sessions.js';
import { TOOL_NAMES } from '../src/tools/register.js';
import { VERSION } from '../src/version.js';

const LOG_LINE = /^agent-ledger [a-z_]+(?: \{(?:"[a-z_]+":(?:-?\d+(?:\.\d+)?|true|false))(?:,"[a-z_]+":(?:-?\d+(?:\.\d+)?|true|false))*\})?$/;

/** The test process environment (already isolated by the setup file) plus the given overrides. */
function childEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return { ...env, ...overrides };
}

describe('bundle', () => {
  it('dist/server.js answers over stdio', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-ledger-bundle-'));
    try {
      const fixture = await writeFixture(root, compareFixture);
      const configDir = join(root, 'config');
      const cacheDir = join(root, 'cache');
      const env = childEnv({
        AGENT_LEDGER_CLAUDE_DIR: fixture.claudeDir,
        AGENT_LEDGER_CONFIG_DIR: configDir,
        AGENT_LEDGER_CACHE_DIR: cacheDir,
      });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['dist/server.js'],
        env,
        stderr: 'pipe',
      });
      const stderrStream = transport.stderr as Readable;
      let stderr = '';
      stderrStream.on('data', (chunk) => {
        stderr += String(chunk);
      });
      const stderrDone = new Promise<void>((resolve) => stderrStream.on('end', resolve));
      const client = new Client({ name: 'bundle-test', version: '0.0.0' });
      await client.connect(transport);
      try {
        expect(client.getServerVersion()).toEqual({ name: 'agent-ledger', version: VERSION });
        const instructions = client.getInstructions() ?? '';
        expect(instructions).toContain('list_sessions');
        expect(instructions).toContain('session_cost');
        expect(instructions).toContain('"current"');

        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
        for (const tool of tools) {
          expect(tool.description).toMatch(/list[- ]price/);
          if (tool.name !== 'list_sessions') {
            expect(tool.description).toContain('"current"');
            expect(tool.description).toContain('6');
          }
        }

        const res = await client.callTool({ name: 'list_sessions', arguments: {} });
        expect(res.isError).toBeFalsy();
        const structured = res.structuredContent as ListSessionsResult;
        expect(structured.totals.sessions).toBe(fixture.sessions.length);
        expect(structured.rows.map((r) => r.session_id).sort()).toEqual(fixture.sessions.map((s) => s.id).sort());
      } finally {
        await client.close();
      }
      await stderrDone;

      // The server used the configured directories for its salt and cache.
      expect(existsSync(join(configDir, 'salt'))).toBe(true);
      expect(existsSync(join(cacheDir, CACHE_FILE))).toBe(true);
      const lines = stderr.trim().split('\n');
      expect(lines).toContain('agent-ledger server_started');
      for (const line of lines) {
        expect(line).toMatch(LOG_LINE);
        for (const canary of fixture.canaries) expect(line).not.toContain(canary.value);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('dist/server.js exits 1 and logs only the failure kind when its config dir is unusable', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-ledger-bundle-'));
    try {
      const blocker = join(root, 'cnrypathblockerfile');
      writeFileSync(blocker, '');
      const run = spawnSync(process.execPath, ['dist/server.js'], {
        env: childEnv({
          AGENT_LEDGER_CLAUDE_DIR: join(root, 'claude'),
          AGENT_LEDGER_CONFIG_DIR: join(blocker, 'config'),
          AGENT_LEDGER_CACHE_DIR: join(root, 'cache'),
        }),
        input: '',
        encoding: 'utf8',
        timeout: 20000,
      });
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toBe('agent-ledger server_start_failed {"fs_error":true}\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('dist/server.js logs only a fixed line and exits 1 when the client stops reading stdout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-ledger-bundle-'));
    try {
      const fixture = await writeFixture(root, compareFixture);
      const child = spawn(process.execPath, ['dist/server.js'], {
        env: childEnv({
          AGENT_LEDGER_CLAUDE_DIR: fixture.claudeDir,
          AGENT_LEDGER_CONFIG_DIR: join(root, 'config'),
          AGENT_LEDGER_CACHE_DIR: join(root, 'cache'),
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.stdin.on('error', () => undefined);
      const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
      // A server that survives the broken pipe is killed, so the test fails instead of hanging.
      const guard = setTimeout(() => child.kill('SIGKILL'), 15000);

      // The client goes away: its end of the server's stdout is closed before the first response.
      child.stdout.destroy();
      const initialize = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'gone', version: '0' } },
      };
      child.stdin.write(`${JSON.stringify(initialize)}\n`);
      const code = await exited;
      clearTimeout(guard);

      expect(code).toBe(1);
      const lines = stderr.trim().split('\n');
      expect(lines).toContain('agent-ledger server_failed {"fs_error":true}');
      for (const line of lines) expect(line).toMatch(LOG_LINE);
      expect(stderr).not.toContain('/home');
      expect(stderr).not.toContain(root);
      expect(stderr).not.toContain(process.cwd());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('dist/server.js holds no absolute path of the build machine', () => {
    const bundle = readFileSync('dist/server.js', 'utf8');
    expect(bundle).not.toContain(process.cwd());
  });
});
