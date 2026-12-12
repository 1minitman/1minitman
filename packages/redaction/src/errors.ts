/**
 * What a log line may say about a caught error (P-0468, MOD-00 behaviour 16; 1MM-STD-14 section 16
 * rule 10). A failed database query's message carries the query and its parameters (Drizzle's
 * "Failed query: … params: …"), and the parameters hold whatever the request carried: a password
 * hash, an e-mail address, a token, a chat message. The driver's own error (postgres-js's
 * `PostgresError`) can quote a value too, in its message, detail, where or hint (`invalid input
 * syntax for type integer: "…"`). So for an error whose chain holds a failed query or a driver
 * error, only the driver code and the class of the innermost cause are logged, never a message.
 */

/** The message Drizzle gives a failed query: its query text and parameters follow. */
export const FAILED_QUERY_PREFIX = 'Failed query:';

const chain = (error: unknown): unknown[] => {
  const out: unknown[] = [];
  const seen = new Set<unknown>();
  for (let e: unknown = error; e && !seen.has(e) && out.length < 16;) {
    seen.add(e);
    out.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  return out;
};

const nameOf = (e: unknown): string => {
  const ctor = (e as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  // Drizzle's DrizzleQueryError keeps the generic `name` "Error": its class names it better.
  if (e instanceof Error) {
    return e.name === 'Error' && typeof ctor === 'string' && ctor !== 'Error' ? ctor : e.name;
  }
  return typeof ctor === 'string' && ctor !== 'Object' ? ctor : typeof e;
};

/** The driver's error class (postgres-js): its message, detail, where and hint may quote values. */
export const DRIVER_ERROR_NAMES = new Set(['PostgresError']);

/**
 * True when the error, or any error in its `cause` chain, is a failed query or a driver error: a
 * database error whose text may carry what the request sent.
 */
export const isQueryError = (error: unknown): boolean =>
  chain(error).some(
    (e) =>
      nameOf(e) === 'DrizzleQueryError' ||
      DRIVER_ERROR_NAMES.has(nameOf(e)) ||
      (typeof (e as { message?: unknown }).message === 'string' &&
        (e as { message: string }).message.startsWith(FAILED_QUERY_PREFIX)),
  );

/**
 * The first driver code in the `cause` chain: a PostgreSQL SQLSTATE (`23505`) or a system code
 * (`ECONNREFUSED`). Undefined when there is none.
 */
export const driverCode = (error: unknown): string | undefined => {
  for (const e of chain(error)) {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^[0-9A-Z_]{2,32}$/.test(code)) return code;
  }
  return undefined;
};

export interface ErrorSummary {
  /** The error's own class name (`DrizzleQueryError`, `TypeError`). */
  name: string;
  /**
   * The first driver code in the chain, when there is one. Named `driver`: the logger redacts any
   * field named like `code` (a one-time code), so a SQLSTATE under that name would be lost.
   */
  driver?: string;
  /** The class of the innermost cause (`PostgresError`), when the error has a cause. */
  cause?: string;
  /** The message, only when no failed query or driver error is in the chain. */
  message?: string;
  /** A failed query or driver error is in the chain: no message, no first stack line. */
  query: boolean;
}

/** A thrown non-error as text; a value `String()` cannot convert (no prototype) by its type. */
const asText = (value: unknown): string => {
  try {
    return String(value);
  } catch {
    return typeof value;
  }
};

/** A summary of a caught error that is safe to log (see the file comment). */
export const errorSummary = (error: unknown): ErrorSummary => {
  const all = chain(error);
  const query = isQueryError(error);
  const code = driverCode(error);
  const innermost = all.length > 1 ? nameOf(all.at(-1)) : undefined;
  const message = query ? undefined : error instanceof Error ? error.message : asText(error);
  return {
    name: nameOf(error),
    ...(code ? { driver: code } : {}),
    ...(innermost ? { cause: innermost } : {}),
    ...(message !== undefined ? { message } : {}),
    query,
  };
};

const isBlank = (char: string | undefined) => char === ' ' || char === '\t';
const isSpace = (char: string | undefined) =>
  char === ' ' || char === '\t' || char === '\n' || char === '\r';

/**
 * Where the first stack frame line starts at or after `from` (a newline, then spaces or tabs, then
 * `at` and a space): the index just past that newline, or -1. One pass over the text, each
 * character read once: no regular expression, so no input can make it slow (CodeQL
 * js/polynomial-redos on #452).
 */
export const frameStart = (text: string, from = 0): number => {
  for (let nl = text.indexOf('\n', from); nl >= 0; nl = text.indexOf('\n', nl + 1)) {
    let i = nl + 1;
    while (isBlank(text[i])) i += 1;
    if (i > nl + 1 && text.startsWith('at', i) && isSpace(text[i + 2])) return nl + 1;
  }
  return -1;
};

/** A stack without the lines before its first frame (they repeat the message). */
export const framesOnly = (stack: string | undefined): string | undefined => {
  if (stack === undefined) return undefined;
  const at = frameStart(stack);
  return at < 0 ? undefined : stack.slice(at);
};
