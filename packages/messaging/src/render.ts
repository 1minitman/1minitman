// Rendering of a notification's copy (MOD-11-WRK-01a, TRX-149), shared by `notifications.deliver`
// and the admin preview and test send (MOD-11-API-04b), so a preview shows what delivery sends.
// Pure: the copy (`i18n_strings`), the values and the link base come in; text or a reason comes out.
//
// v1 renders plain text only: no MJML layout exists yet (NT3, GAP-MOD11-05). An ICU string may use
// simple arguments (`{code}`) and the doubled apostrophe (`''`); any other ICU syntax (plural,
// select, a quoted brace) is copy the worker cannot render, and the row waits for better copy.

/** One published string of `i18n_strings`. */
export interface Copy {
  value: string;
  isIcu: boolean;
}

export type Rendered =
  | { ok: true; text: string }
  /** The copy uses ICU syntax beyond simple arguments. */
  | { ok: false; reason: 'unrenderable' }
  /** The copy names an argument the row does not supply. */
  | { ok: false; reason: 'missing_value'; name: string };

const ARGUMENT = /\{([a-z][a-z0-9_]*)\}/gi;

/** The argument names a string uses; none for a string that is not ICU. */
export const argumentsOf = (copy: Copy): string[] =>
  copy.isIcu ? [...copy.value.matchAll(ARGUMENT)].map((match) => match[1] as string) : [];

/** Fills a string's simple arguments from `values`. */
export const renderCopy = (copy: Copy, values: Readonly<Record<string, string>>): Rendered => {
  if (!copy.isIcu) return { ok: true, text: copy.value };
  const literals = copy.value.split(ARGUMENT).filter((_, index) => index % 2 === 0);
  // A brace left outside a simple argument is plural, select or the like; an apostrophe before a
  // special character starts an ICU quote. A lone apostrophe elsewhere is literal text.
  if (literals.some((part) => /[{}]/.test(part)) || /(^|[^'])'[{}#|]/.test(copy.value)) {
    return { ok: false, reason: 'unrenderable' };
  }
  const missing = argumentsOf(copy).find((name) => values[name] === undefined);
  if (missing !== undefined) return { ok: false, reason: 'missing_value', name: missing };
  const text = copy.value
    .split(ARGUMENT)
    .map((part, index) => (index % 2 === 0 ? part.replaceAll("''", "'") : (values[part] ?? '')))
    .join('');
  return { ok: true, text };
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
