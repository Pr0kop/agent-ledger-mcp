import { chmod, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { errnoCode, type Logger } from './log.js';

/**
 * Sets the mode of a file or directory this code has just created. It was created with at most
 * these bits, so a file system that cannot set them (EPERM, EROFS, ENOTSUP and the like) only keeps
 * the bits an unusual umask removed: that is logged without details and the work goes on. A path
 * that is gone (ENOENT) still fails.
 */
export async function restrictMode(path: string, mode: number, logger: Logger): Promise<void> {
  try {
    await chmod(path, mode);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') throw error;
    logger.event('mode_not_set');
  }
}

/**
 * Creates `dir` and its missing parents with mode 0700 whatever the umask. The path is normalized
 * first, so `..` never walks through a folder created on the way. Only directories created here, on
 * the chain from the first one mkdir created down to `dir`, get that mode: an existing one, such as
 * a shared directory a variable points at or any of its parents, keeps its own.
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
