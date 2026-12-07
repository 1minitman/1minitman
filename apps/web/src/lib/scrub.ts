/**
 * What an error report may carry out of the browser [TR §14], 1MM-STD-16 section 11. The API
 * and the worker hold the server rule (`apps/api/src/platform/redact.ts`); this is the browser's
 * share of it, kept to the values a browser event can hold: free text and URLs.
 */

export const REDACTED = '[redacted]';

const VALUE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED],
  [/[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[A-Za-z]{2,}/g, REDACTED],
];

/**
 * `https://host/path?x=1#y` and `/path?x=1` lose their query string and fragment: a payment
 * return address carries the transaction reference there.
 */
const QUERY_IN_URL = /((?:\bhttps?:\/\/|(?<![\w/])\/)[^\s?#"'<>]*)[?#][^\s"'<>]*/g;

/** Scrubs URL query strings, credentials and e-mail addresses out of free text. */
export const scrubText = (text: string): string =>
  VALUE_PATTERNS.reduce(
    (out, [pattern, replacement]) => out.replace(pattern, replacement),
    text.replace(QUERY_IN_URL, '$1'),
  );

const MAX_DEPTH = 12;

/** Scrubs every string in a value, at any depth. */
export const scrubDeep = (value: unknown, depth = 0): unknown => {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = scrubDeep(item, depth + 1);
  return out;
};
