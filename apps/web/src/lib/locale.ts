import { DEFAULT_LOCALE, isLocale, type Locale } from '@1minitman/i18n';

/**
 * The web app's language (1MM-STD-17 §8.3, P-1090): a signed-in member reads in `users.locale`
 * (`locale` in `GET /v1/me`); before sign-in, the `mm_locale` cookie the website keeps when the
 * member arrives from it; otherwise English. The active locale picks the bundled catalogue, the
 * published catalogue that is laid over it, the formatting locale and `<html lang>` (§8 point 3).
 */
export const LOCALE_COOKIE = 'mm_locale';

/** The `mm_locale` value in a `document.cookie` string, when it is an app locale. */
export const cookieLocale = (cookies: string | undefined): Locale | undefined => {
  for (const part of (cookies ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== LOCALE_COOKIE) continue;
    let value = rest.join('=');
    try {
      value = decodeURIComponent(value);
    } catch {
      return undefined;
    }
    return isLocale(value) ? value : undefined;
  }
  return undefined;
};

/** The locale before sign-in: the cookie when it is valid, else English. */
export const signedOutLocale = (cookies: string | undefined): Locale =>
  cookieLocale(cookies) ?? DEFAULT_LOCALE;

/** The locale of a signed-in member: `users.locale`, English for anything that is not one. */
export const memberLocale = (me: { locale?: unknown } | undefined): Locale =>
  isLocale(me?.locale) ? me.locale : DEFAULT_LOCALE;

/** The page's cookies, or undefined where there is no document (tests, the build). */
const pageCookies = () => (typeof document === 'undefined' ? undefined : document.cookie);

let active: Locale = signedOutLocale(pageCookies());
const listeners = new Set<(locale: Locale) => void>();

/** Declares the language on the page: `<html lang>` (1MM-STD-17 §8 point 3). */
const declare = (locale: Locale) => {
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
};
declare(active);

export const activeLocale = (): Locale => active;

/** Makes `locale` the active one; listeners hear of a change only. */
export const setLocale = (locale: Locale) => {
  declare(locale);
  if (locale === active) return;
  active = locale;
  for (const listener of listeners) listener(locale);
};

/** The member signed in: their `users.locale` wins (GAP-STD17-03). */
export const applyMemberLocale = (me: { locale?: unknown } | undefined) =>
  setLocale(memberLocale(me));

/** The member signed out: back to the cookie, else English. */
export const applySignedOutLocale = () => setLocale(signedOutLocale(pageCookies()));

/** Called with the new locale on each change. Returns the unsubscribe. */
export const onLocaleChange = (listener: (locale: Locale) => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
