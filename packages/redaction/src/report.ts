/**
 * What an error report may carry off a client: the billing web app's browser and the member
 * app's device [TR §14], 1MM-STD-12 section 3.1, 1MM-STD-16 section 11.
 * It cannot know a person's name in free text: never put one in an error message.
 *
 * Two nets. A field is dropped by its NAME when one word of it is sensitive (see `keys.ts`).
 * Every string is scrubbed by its SHAPE: addresses lose their query, fragment, sign-in part and
 * identifier-like path segments; e-mail addresses, credentials, long digit runs and long opaque
 * runs are replaced. The rule errs towards removing too much: a report is for finding a fault,
 * not for reading data.
 */

import { endsSafely, isReportSensitiveKey as isSensitiveKey, REDACTED } from './keys';

/** `https://host/path`, or a path from the root (`/billing/return`). */
const ADDRESS = /(?:\bhttps?:\/\/[^\s/?#"'<>]*|(?<![\w/.:]))(?:\/[^\s?#"'<>]*)?/g;

/** A path segment that reads as an identifier: long, with a digit, and not a file name. */
const isIdentifierSegment = (segment: string): boolean =>
  segment.length >= 8 && /\d/.test(segment) && !segment.includes('.');

const scrubPath = (address: string): string =>
  address.replace(/(?<=\/)[^/]+/g, (segment, offset: number, whole: string) => {
    // The host of `https://host/…` is the text between the second and third slash.
    const isHost = /^https?:\/\/$/i.test(whole.slice(0, offset));
    return !isHost && isIdentifierSegment(segment) ? '[id]' : segment;
  });

/** An opaque run (a key, a hash, a session value) has letters and digits and few slashes. */
const isOpaque = (run: string): boolean =>
  /\d/.test(run) && /[A-Za-z]/.test(run) && (run.match(/\//g)?.length ?? 0) * 10 < run.length;

/**
 * `2026-12-07 03:59:13`: a calendar date, one space, a time of day. The digit-run rule stops at a
 * colon, so the run it sees ends after the hour; with dots or nothing between the parts it sees
 * the whole time.
 */
const DATE_AND_TIME =
  /^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) (?:[01]\d|2[0-3])(?:\.?[0-5]\d){0,2}$/;

export interface ScrubTextOptions {
  /** Keep path segments as they are: a script address in a stack frame must stay findable. */
  keepPaths?: boolean;
  /** Keep long runs of digits and opaque characters: the value is an identifier. */
  keepRuns?: boolean;
}

/** Scrubs free text of everything personal or secret that has a recognisable shape. */
export const scrubText = (text: string, options: ScrubTextOptions = {}): string => {
  let out = text
    // `https://user:pass@host` loses its sign-in part and keeps the host.
    .replace(/(\bhttps?:\/\/)[^\s/@"'<>]+@/gi, '$1')
    // A query string or fragment after an address, or any `?key=…` run.
    .replace(/((?:\bhttps?:\/\/|(?<![\w/])\/)[^\s?#"'<>]*)[?#][^\s"'<>]*/g, '$1')
    .replace(/\?[\w%.~+-]+=[^\s"'<>]*/g, '');
  if (!options.keepPaths) out = out.replace(ADDRESS, (address) => scrubPath(address));
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED)
    // E-mail addresses, plain and percent-encoded.
    .replace(/[^\s@"'<>(),;:]+(?:@|%40)[^\s@"'<>(),;:]+\.[A-Za-z]{2,}/gi, REDACTED)
    // `key=value`, `key: value` and `"key":"value"` where the key is a sensitive name.
    .replace(
      /(["']?)([A-Za-z][\w.-]*)\1(\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s&,;}"']+)/g,
      (match, quote: string, key: string, separator: string) =>
        isSensitiveKey(key) ? `${quote}${key}${quote}${separator}${REDACTED}` : match,
    );
  if (!options.keepRuns) {
    out = out
      // Phone and card numbers: 9 digits or more, with or without separators. The run is read
      // wherever it starts (after a dot too) and to its end, so no part of a long number is left
      // behind. A date followed by a time of day has the same shape and is kept: it says when,
      // not who.
      .replace(/(?<!\w)\+?\d(?:[\s().-]{0,2}\d){8,}(?!\w)/g, (run) =>
        DATE_AND_TIME.test(run) ? run : REDACTED,
      )
      // Keys, hashes and session values.
      .replace(/[A-Za-z0-9_+/=-]{32,}/g, (run) => (isOpaque(run) ? REDACTED : run));
  }
  return out;
};

/** Stack frame fields that hold a script address: needed whole to place the fault. */
const SCRIPT_ADDRESS_KEYS = new Set(['filename', 'abs_path']);

/**
 * Fields the SDK writes itself, whose names the rule would drop for one word (`code`) or whose
 * values are identifiers of the build, not of a person.
 */
const STRUCTURAL_KEYS = new Set(['status_code', 'release', 'environment', 'sdk', 'debug_meta']);

const MAX_DEPTH = 12;

/** Applies both nets to a value at any depth. */
export const scrubDeep = (value: unknown, depth = 0, key = ''): unknown => {
  if (typeof value === 'string') {
    return scrubText(value, {
      keepPaths: SCRIPT_ADDRESS_KEYS.has(key),
      keepRuns: endsSafely(key) || SCRIPT_ADDRESS_KEYS.has(key),
    });
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  // Items of a list are read under the list's own name.
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, depth + 1, key));
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    if (STRUCTURAL_KEYS.has(name)) out[name] = item;
    else out[name] = isSensitiveKey(name) ? REDACTED : scrubDeep(item, depth + 1, name);
  }
  return out;
};
