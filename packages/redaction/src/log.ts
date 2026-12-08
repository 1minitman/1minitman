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

import { scrubEmails } from './email';
import { isSensitiveKey, REDACTED } from './keys';

const CREDENTIALS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED],
];

// A bearer secret carried in a path segment: the admin invite link (MOD-01 rule 16).
const INVITE_PATH = /(\/invites\/)[^/\s?#"']+/g;

/**
 * Scrubs credentials and e-mail addresses out of free text. The order is fixed: credentials,
 * then e-mail addresses (`scrubEmails`, one pass), then the invite path.
 */
export const redactText = (text: string): string =>
  scrubEmails(
    CREDENTIALS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text),
  ).replace(INVITE_PATH, `$1${REDACTED}`);

const MAX_DEPTH = 8;

const hasToJSON = (value: object): value is { toJSON: () => unknown } =>
  typeof (value as { toJSON?: unknown }).toJSON === 'function';

const redactValue = (value: unknown, depth: number, seen: WeakSet<object>): unknown => {
  if (typeof value === 'string') return redactText(value);
  if (value instanceof Error) {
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
