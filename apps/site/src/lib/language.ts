// W04 language switcher (MOD-02-WEB-01b): the links it offers, the stored choice and the
// first-visit suggestion. Pure functions; the DOM is in src/components/LanguageSwitcher.astro.
//
// Pre-ruled Q2: every built locale is a real link in the page as built, so the switcher works
// without JavaScript and while the API is down; once the config is read, languages it marks
// `enabled: false` are hidden (DEC-011). Q8: the suggestion compares `navigator.languages` with
// the offered languages; nothing ever redirects; a choice is kept in the `mm_locale` cookie.

/** The locales the site is built in, English first (DN-11). */
export const BUILT_LOCALES = ['en', 'pcm', 'fr'] as const;
export type SiteLocaleCode = (typeof BUILT_LOCALES)[number];

/**
 * The names in the page as built, each in its own language [WEB W04] Fields. After the config
 * is read, its `native_name` (admin-managed, `languages`) replaces them (GAP-MOD02-62 (a)).
 */
export const BUILT_NATIVE_NAMES: Record<SiteLocaleCode, string> = {
  en: 'English',
  pcm: 'Naijá',
  fr: 'Français',
};

export const LOCALE_COOKIE = 'mm_locale';
/** A year, in seconds. */
const COOKIE_MAX_AGE = 31_536_000;

export const isBuiltLocale = (value: unknown): value is SiteLocaleCode =>
  typeof value === 'string' && (BUILT_LOCALES as readonly string[]).includes(value);

/** The address of `path` (without its locale prefix) in `locale`: English at the root. */
export const pathIn = (locale: SiteLocaleCode, path: string): string =>
  locale === 'en' ? path : `/${locale}${path === '/' ? '/' : path}`;

export interface SwitcherItem {
  code: SiteLocaleCode;
  href: string;
  /** False when this page has no copy in the language: the link goes to the English page. */
  translated: boolean;
  current: boolean;
}

/**
 * One link per built locale. A page that exists only in some languages (404, /sw-kill) links
 * the others to its English copy, shown with the "(English)" note [WEB W04] States.
 */
export function switcherItems(
  current: SiteLocaleCode,
  path: string,
  available: readonly SiteLocaleCode[],
  /** The locales this build makes (P-1084): a disabled locale has no page, so no link. */
  built: readonly SiteLocaleCode[] = BUILT_LOCALES,
): SwitcherItem[] {
  return BUILT_LOCALES.filter((code) => built.includes(code)).map((code) => {
    const translated = available.includes(code);
    return {
      code,
      href: pathIn(translated ? code : 'en', path),
      translated,
      current: code === current,
    };
  });
}

/** A config entry for a language: the part the switcher reads. */
export interface OfferedLocale {
  code: string;
  native_name: string;
  enabled: boolean;
}

/**
 * Whether the switcher shows `code` once the config is read: a language the config marks
 * disabled is hidden, except the page's own. One the config does not list stays (Q2).
 */
export function isOffered(
  code: string,
  current: string,
  locales: readonly OfferedLocale[],
): boolean {
  if (code === current) return true;
  return locales.find((entry) => entry.code === code)?.enabled !== false;
}

/** The name to show: the config's when it has one, else the built one. */
export function nativeName(code: SiteLocaleCode, locales: readonly OfferedLocale[]): string {
  const name = locales.find((entry) => entry.code === code)?.native_name.trim();
  return name || BUILT_NATIVE_NAMES[code];
}

/** The `mm_locale` value in a `document.cookie` string, when it is a built locale. */
export function storedLocale(cookies: string): SiteLocaleCode | null {
  for (const part of cookies.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === LOCALE_COOKIE) {
      const value = decodeURIComponent(rest.join('='));
      return isBuiltLocale(value) ? value : null;
    }
  }
  return null;
}

/** The cookie that keeps a choice for a year, on the whole site; `Secure` over https. */
export const localeCookie = (locale: SiteLocaleCode, https: boolean): string =>
  `${LOCALE_COOKIE}=${locale}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax${https ? '; Secure' : ''}`;

/**
 * The language to suggest on a first visit [WEB §3.8]: only on an English page, only when no
 * choice is stored, and only when the browser prefers pcm or fr to English. The browser's list
 * is read in order; English, or an earlier language the site lacks, ends nothing, but English
 * met first means no suggestion. Disabled languages are never suggested.
 */
export function suggestion(input: {
  current: SiteLocaleCode;
  stored: SiteLocaleCode | null;
  preferred: readonly string[];
  locales: readonly OfferedLocale[];
}): SiteLocaleCode | null {
  const { current, stored, preferred, locales } = input;
  if (current !== 'en' || stored) return null;
  for (const tag of preferred) {
    const primary = tag.toLowerCase().split('-')[0];
    if (primary === 'en') return null;
    if ((primary === 'pcm' || primary === 'fr') && isOffered(primary, current, locales)) {
      return primary;
    }
  }
  return null;
}

/** The link with the page's anchor kept, so switching lands on the same section [WEB W04]. */
export const withAnchor = (href: string, hash: string): string =>
  hash && hash !== '#' ? `${href.split('#')[0]}${hash}` : href;
