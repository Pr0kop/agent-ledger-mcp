import { homedir } from 'node:os';
import { failureLine, runCli } from '../doctor.js';

// Errors outside runCli (a closed stdout pipe gives EPIPE) would otherwise reach Node's default
// handler, which prints the message and a stack with the install path.
const fail = (error: unknown): never => {
  try {
    process.stderr.write(failureLine(error));
  } catch {
    // stderr is gone too: nothing more can be reported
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
