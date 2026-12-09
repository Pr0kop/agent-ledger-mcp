import { homedir } from 'node:os';
import { failureLine, runCli } from '../doctor.js';

// Node's default handler would print the error with a stack that names the install path.
const fail = (error: unknown): never => {
  try {
    process.stderr.write(failureLine(error));
  } catch {
    // stderr is gone too
  }
  process.exit(1);
};
// A closed stderr fails with EPIPE as an error event; the report on stdout still counts.
process.stderr.on('error', () => undefined);
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  homedir: homedir(),
  out: (s) => {
    process.stdout.write(s);
  },
  err: (s) => {
    process.stderr.write(s);
  },
});
