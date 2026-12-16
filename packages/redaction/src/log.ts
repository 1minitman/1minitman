/**
 * The logger's redaction backstop for the API and the worker (MOD-00 plan section 4.1 behaviour
 * 16, GAP-STD16-05, REP-035, REP-037). The method is not passing the value (1MM-STD-16 section
 * 11); this catches the slip.
 *
 * A field is dropped by its name (see `keys.ts`). String values anywhere are also scrubbed of
 * bearer credentials, JSON Web Tokens and e-mail addresses, so an error message that quotes one
 * does not carry it into the log. Server logs get no more than that: the wider scrubbing of
 * `report.ts` is for what leaves a client.
 */

import { scrubCredentials } from './credentials';
import { scrubEmails } from './email';
import { errorSummary, FAILED_QUERY_PREFIX, isQueryError } from './errors';
import { isSensitiveKey, REDACTED } from './keys';

// A bearer secret carried in a path segment: the admin invite link (MOD-01 rule 16).
const INVITE_PATH = /(\/invites\/)[^/\s?#"']+/g;

/**
 * Replaces a failed query's text and parameters (Drizzle's "Failed query: <sql>\nparams: <values>")
 * and everything after them with `Failed query: [redacted]` (P-0468). Nothing inside can be taken
 * as their end: a parameter may hold any text, "\n    at …" included (reviewer, #452), so the
 * rest of the text goes too (a raw stack loses its frames; the API's error handler keeps them
 * through `framesOnly`). One `indexOf`, no regular expression (CodeQL js/polynomial-redos).
 */
const scrubFailedQueries = (text: string): string => {
  const at = text.indexOf(FAILED_QUERY_PREFIX);
  return at < 0 ? text : `${text.slice(0, at)}${FAILED_QUERY_PREFIX} ${REDACTED}`;
};

/**
 * Scrubs a failed query's text and parameters, credentials and e-mail addresses out of free text.
 * The order is fixed: the failed query first (its parameters may hold anything), then credentials
 * (`scrubCredentials`), e-mail addresses (`scrubEmails`) and the invite path. Each reads the text
 * once.
 */
export const redactText = (text: string): string =>
  scrubEmails(scrubCredentials(scrubFailedQueries(text))).replace(INVITE_PATH, `$1${REDACTED}`);

const MAX_DEPTH = 8;

const hasToJSON = (value: object): value is { toJSON: () => unknown } =>
  typeof (value as { toJSON?: unknown }).toJSON === 'function';

const redactValue = (value: unknown, depth: number, seen: WeakSet<object>): unknown => {
  if (typeof value === 'string') return redactText(value);
  if (value instanceof Error) {
    // A database error (a failed query, the driver's own error, anywhere in its cause chain) is
    // written as its class, driver code and cause class only: its message, detail, where and hint
    // may quote what the request sent (P-0468).
    if (isQueryError(value)) {
      const { query: _query, ...summary } = errorSummary(value);
      return summary;
    }
    return { name: value.name, message: redactText(value.message) };
  }
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  // Any other object is walked too, not only plain ones: `JSON.stringify` writes a class
  // instance's own fields and whatever `toJSON()` returns (a `URL`, a vendor SDK object), so
  // passing them through unwalked would log a `password` field verbatim.
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (!Array.isArray(value) && hasToJSON(value)) {
    seen.add(value);
    const out = redactValue(value.toJSON(), depth + 1, seen);
    seen.delete(value);
    return out;
  }
  seen.add(value);
  const out = Array.isArray(value)
    ? value.map((item) => redactValue(item, depth + 1, seen))
    : redactFieldsAt(value as Record<string, unknown>, depth + 1, seen);
  seen.delete(value);
  return out;
};

const redactFieldsAt = (
  fields: Record<string, unknown>,
  depth: number,
  seen: WeakSet<object>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redactValue(value, depth, seen);
  }
  return out;
};

/** A copy of `fields` that is safe to log; the input is not changed. */
export const redactFields = (fields: Record<string, unknown>): Record<string, unknown> =>
  redactFieldsAt(fields, 0, new WeakSet());
