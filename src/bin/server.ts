import { homedir } from 'node:os';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from '../config.js';
import { createStderrLogger, isFsError } from '../log.js';
import { createServer } from '../server.js';

const logger = createStderrLogger();

// Logging is best effort: when the client closes the server's stderr, writes fail with EPIPE as
// an error event on process.stderr, which without a listener would end the server.
process.stderr.on('error', () => undefined);

// Errors outside tool handlers (a client that stops reading stdout gives EPIPE) would otherwise
// reach Node's default handler, which prints the message and a stack with the install path.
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
  // The error may name a path (salt or cache directory): only its kind is logged, never its text.
  logger.event('server_start_failed', { fs_error: isFsError(error) });
  process.exit(1);
}
