/**
 * One JSON line per log entry: info and warn to stdout, error to stderr, which systemd (or
 * CloudWatch on AWS) keeps. Under systemd each line starts with its syslog priority, so
 * `journalctl --user -u trade-exec -p err` filters to errors.
 *
 * Never log a key, a secret, a passphrase, a signature or a whole BloFin answer.
 */

export type LogLevel = 'info' | 'warn' | 'error';
type Fields = Record<string, unknown>;

const PRIORITY: Record<LogLevel, string> = { info: '<6>', warn: '<4>', error: '<3>' };
const underSystemd = Boolean(process.env.INVOCATION_ID);

function errorFields(value: unknown): unknown {
  if (!(value instanceof Error)) return value;
  return { name: value.name, message: value.message, stack: value.stack?.split('\n').slice(0, 10).join('\n') };
}

function write(level: LogLevel, message: string, fields: Fields = {}): void {
  const line: Record<string, unknown> = { at: new Date().toISOString(), level, msg: message };
  for (const [key, value] of Object.entries(fields)) line[key] = errorFields(value);
  const text = JSON.stringify(line, (_key, item) => (typeof item === 'bigint' ? item.toString() : item));
  const out = `${underSystemd ? PRIORITY[level] : ''}${text}\n`;
  if (level === 'error') process.stderr.write(out);
  else process.stdout.write(out);
}

export const log = {
  /** Turned off by the tests. */
  quiet: false,
  info(message: string, fields?: Fields) {
    if (!log.quiet) write('info', message, fields);
  },
  warn(message: string, fields?: Fields) {
    if (!log.quiet) write('warn', message, fields);
  },
  error(message: string, fields?: Fields) {
    if (!log.quiet) write('error', message, fields);
  },
};

/** The last six characters of an id, for a log line. */
export const mask = (id: string | null | undefined): string => (id ? `…${id.slice(-6)}` : '-');
