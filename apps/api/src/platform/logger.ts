import { driverCode, redactFields, redactText } from '@1minitman/redaction';

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

/**
 * Structured JSON logs, one line per event (Technical Reference 14).
 * Never pass message bodies, passwords, codes, tokens, face data or card data as fields. Every
 * line goes through `redactFields` as a backstop (MOD-00 behaviour 16): a sensitive field is
 * written as `[redacted]`, and credentials and e-mail addresses are scrubbed out of text.
 */
export const createLogger = (level: Level, base: Record<string, unknown> = {}): Logger => {
  const write = (lvl: Level, message: string, fields?: Record<string, unknown>) => {
    if (ORDER[lvl] < ORDER[level]) return;
    const line = JSON.stringify({
      time: new Date().toISOString(),
      level: lvl,
      message: redactText(message),
      ...redactFields({ ...base, ...fields }),
    });
    (lvl === 'error' ? console.error : console.log)(line);
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (fields) => createLogger(level, { ...base, ...fields }),
  };
};

/**
 * A payload-free label for a caught error, for log lines: the driver code (PostgreSQL SQLSTATE,
 * a system error code) or the error's name, never its message. A PostgreSQL message can quote the
 * offending value and a vendor library's can quote a request, so only Sentry receives the message
 * (1MM-STD-14 section 16 rule 10). The worker's logger has the same function (P-1328).
 */
export const errorLabel = (error: unknown): string =>
  // The whole `cause` chain is walked (P-0468): a failed query wraps the driver's error.
  driverCode(error) ?? (error instanceof Error ? error.name : 'unknown');
