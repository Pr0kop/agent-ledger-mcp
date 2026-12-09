import { homedir } from 'node:os';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from '../config.js';
import { createStderrLogger, isFsError } from '../log.js';
import { createServer } from '../server.js';

const logger = createStderrLogger();

// A closed stderr emits EPIPE as an error event, which without a listener would end the server.
process.stderr.on('error', () => undefined);

// Node's default handler would print the error with a stack that names the install path.
const fail = (error: unknown): never => {
  logger.event('server_failed', { fs_error: isFsError(error) });
  process.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

try {
  const config = loadConfig(process.env, process.cwd(), homedir());
  const server = await createServer({ config, logger });
  await server.connect(new StdioServerTransport());
  logger.event('server_started');
} catch (error) {
  // The error may name a path: only its kind is logged.
  logger.event('server_start_failed', { fs_error: isFsError(error) });
  process.exit(1);
}
