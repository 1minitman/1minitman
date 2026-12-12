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

/**
 * An error's stack without its first line, which repeats the message. The cut is made at the end
 * of the known header (`${name}: ${message}`), never by looking for something frame-shaped: a
 * parameter of a failed query can itself hold "\n    at …" (a chat body), and a cut there would
 * keep the rest of the message (reviewer, #452). A stack that does not start with the header is
 * dropped whole. No regular expression (CodeQL js/polynomial-redos).
 */
export const framesOnly = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  const header = error.message === '' ? error.name : `${error.name}: ${error.message}`;
  if (!error.stack.startsWith(header)) return undefined;
  const rest = error.stack.slice(header.length);
  const frames = rest.startsWith('\n') ? rest.slice(1) : rest;
  return frames === '' ? undefined : frames;
};
