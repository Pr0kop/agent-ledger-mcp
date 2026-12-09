import { chmod, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { errnoCode, type Logger } from './log.js';

/** Created with at most these bits, so a failed chmod is only logged; a missing path still fails. */
export async function restrictMode(path: string, mode: number, logger: Logger): Promise<void> {
  try {
    await chmod(path, mode);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') throw error;
    logger.event('mode_not_set');
  }
}

/**
 * Mode 0700 whatever the umask, but only for directories created here (a shared one keeps its own).
 * Normalized first, so `..` never walks through a folder created on the way.
 */
export async function makePrivateDir(dir: string, logger: Logger): Promise<void> {
  const target = resolve(dir);
  const first = await mkdir(target, { recursive: true, mode: 0o700 });
  if (first === undefined) return;
  const top = resolve(first);
  for (let path = target; ; path = dirname(path)) {
    const rel = relative(top, path);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
    await restrictMode(path, 0o700, logger);
    if (rel === '') return;
  }
}
