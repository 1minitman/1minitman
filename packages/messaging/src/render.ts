// Rendering of a notification's copy (MOD-11-WRK-01a, TRX-149), shared by `notifications.deliver`
// and the admin preview and test send (MOD-11-API-04b), so a preview shows what delivery sends.
// Pure: the copy (`i18n_strings`), the values and the link base come in; text or a reason comes out.
//
// v1 renders plain text only: no MJML layout exists yet (NT3, GAP-MOD11-05). ICU copy is formatted
// with `intl-messageformat` (GAP-MOD11-19, owner decision of 11 Dec 2026): simple arguments,
// plural, selectordinal and select, `#`, and ICU quoting. Plural rules and `#` follow the copy's
// own locale. Tags are text (`ignoreTag`), as the catalogue's validation reads them. A date or
// time argument has no defined input among a row's text values, so copy using one is not rendered.
import { type MessageFormatElement, TYPE, parse } from '@formatjs/icu-messageformat-parser';
import { IntlMessageFormat } from 'intl-messageformat';

/** One published string of `i18n_strings`. */
export interface Copy {
  value: string;
  isIcu: boolean;
  /** The locale the string is written in: its plural rules and number format. English if unset. */
  locale?: string;
}

export type Rendered =
  | { ok: true; text: string }
  /** The copy does not parse as ICU, or uses what delivery cannot fill (a date or time). */
  | { ok: false; reason: 'unrenderable' }
  /** The copy names an argument the row does not supply (or not as the number a plural needs). */
  | { ok: false; reason: 'missing_value'; name: string };

const OPTIONS = { ignoreTag: true, requiresOtherClause: true } as const;

interface Needs {
  /** Every argument, in order of first use. */
  names: string[];
  /** The arguments formatted as numbers: plural, selectordinal and number. */
  numbers: Set<string>;
  /** A date or time argument. */
  dated: boolean;
}

const needsOf = (elements: readonly MessageFormatElement[], needs: Needs): Needs => {
  for (const element of elements) {
    if ('value' in element && element.type !== TYPE.literal) {
      if (!needs.names.includes(element.value)) needs.names.push(element.value);
    }
    if (element.type === TYPE.plural || element.type === TYPE.number) {
      needs.numbers.add(element.value);
    }
    if (element.type === TYPE.date || element.type === TYPE.time) needs.dated = true;
    if (element.type === TYPE.plural || element.type === TYPE.select) {
      for (const option of Object.values(element.options)) needsOf(option.value, needs);
    }
    if (element.type === TYPE.tag) needsOf(element.children, needs);
  }
  return needs;
};

/** What an ICU string needs, or null when it does not parse. */
const needsOfCopy = (value: string): Needs | null => {
  try {
    return needsOf(parse(value, OPTIONS), { names: [], numbers: new Set(), dated: false });
  } catch {
    return null;
  }
};

/** The argument names a string uses, nested ones included; none for a string that is not ICU. */
export const argumentsOf = (copy: Copy): string[] =>
  copy.isIcu ? (needsOfCopy(copy.value)?.names ?? []) : [];

/** Formats a string from `values`: a number argument takes its value as a number. */
export const renderCopy = (copy: Copy, values: Readonly<Record<string, string>>): Rendered => {
  if (!copy.isIcu) return { ok: true, text: copy.value };
  const needs = needsOfCopy(copy.value);
  if (needs === null || needs.dated) return { ok: false, reason: 'unrenderable' };
  const filled: Record<string, string | number> = {};
  for (const name of needs.names) {
    const value = values[name];
    if (value === undefined) return { ok: false, reason: 'missing_value', name };
    if (needs.numbers.has(name)) {
      const number = value.trim() === '' ? Number.NaN : Number(value);
      if (!Number.isFinite(number)) return { ok: false, reason: 'missing_value', name };
      filled[name] = number;
    } else {
      filled[name] = value;
    }
  }
  try {
    const format = new IntlMessageFormat(copy.value, copy.locale ?? 'en', undefined, OPTIONS);
    return { ok: true, text: String(format.format(filled)) };
  } catch {
    return { ok: false, reason: 'unrenderable' };
  }
};

export type Link =
  /** The template has no web link (a screen id of the app, or `none`). */
  | { kind: 'none' }
  | { kind: 'link'; url: string }
  /** The link's origin is not set in this environment (GAP-MOD11-14). */
  | { kind: 'no_base' }
  /** The path names a value (`:token`) the row does not supply. */
  | { kind: 'missing_value'; name: string };

/**
 * `text` without its trailing slashes, in one pass from the end. A regular expression such as
 * `/\/+$/` retries from every slash and takes quadratic time on a long run of them that does not
 * end the string (code scanning alert #13, P-0336).
 */
const withoutTrailingSlashes = (text: string): string => {
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end -= 1;
  return text.slice(0, end);
};

/**
 * The web link of a template (GAP-MOD11-14): a `deep_link` that is a path (`/invite/:token`) on
 * `base`, each `:name` filled from `values`, URL-encoded. Anything else is not a web link.
 */
export const buildLink = (
  deepLink: string,
  base: string | undefined,
  values: Readonly<Record<string, string>>,
): Link => {
  if (!deepLink.startsWith('/')) return { kind: 'none' };
  if (!base) return { kind: 'no_base' };
  let missing: string | undefined;
  const path = deepLink.replace(/:([a-z][a-z0-9_]*)/gi, (_, name: string) => {
    const value = values[name];
    if (value === undefined) missing ??= name;
    return encodeURIComponent(value ?? '');
  });
  if (missing !== undefined) return { kind: 'missing_value', name: missing };
  return { kind: 'link', url: `${withoutTrailingSlashes(base)}${path}` };
};

/** The template values of a row's plain params: strings, numbers and booleans as text. */
export const plainValues = (params: Readonly<Record<string, unknown>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(params)
      .filter(
        ([name, value]) =>
          !name.endsWith('_enc') && ['string', 'number', 'boolean'].includes(typeof value),
      )
      .map(([name, value]) => [name, String(value)]),
  );
