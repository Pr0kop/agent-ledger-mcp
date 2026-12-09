export type LogEvent =
  | 'server_started'
  | 'ledger_loaded'
  | 'cache_reset'
  | 'cache_write_failed'
  | 'file_unreadable'
  | 'invalid_labels_setting'
  | 'pricing_override_invalid'
  | 'salt_replaced'
  | 'tool_failed'
  | 'duplicate_session_id'
  | 'server_start_failed'
  | 'server_failed'
  | 'relative_path_ignored'
  | 'mode_not_set';

export type LogFields = Record<string, number | boolean>;

export interface Logger {
  event(name: LogEvent, fields?: LogFields): void;
}

const KEY_PATTERN = /^[a-z_]{1,40}$/;
const ERRNO_CODE = /^E[A-Z0-9]+$/;

/** The `code` of an error object, such as ENOENT or ERR_INVALID_ARG_TYPE; undefined when there is none. */
export function errnoCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

/** True for file system errors (an errno code such as EACCES or ENOENT), false for Node's ERR_* codes. */
export function isFsError(error: unknown): boolean {
  const code = errnoCode(error);
  return typeof code === 'string' && ERRNO_CODE.test(code);
}

function formatLine(name: LogEvent, fields?: LogFields): string {
  const kept = new Map<string, number | boolean>();
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (!KEY_PATTERN.test(key) || key === '__proto__') continue;
    // The type is only a compile-time promise: enforce it for untyped callers too.
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      kept.set(key, value);
    }
  }
  if (kept.size === 0) return `agent-ledger ${name}`;
  return `agent-ledger ${name} ${JSON.stringify(Object.fromEntries(kept))}`;
}

export function createStderrLogger(
  write: (line: string) => void = (line) => {
    process.stderr.write(line);
  },
): Logger {
  return {
    event(name, fields) {
      try {
        write(`${formatLine(name, fields)}\n`);
      } catch {
        // A writer that throws must not stop the server: the line is lost, the work goes on. A
        // closed stderr pipe fails later, as an error event the entry points listen to.
      }
    },
  };
}

export function createMemoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    event(name, fields) {
      lines.push(formatLine(name, fields));
    },
  };
}
