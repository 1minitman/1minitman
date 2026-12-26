// The website's locale set, decided once per build (P-1084, TRX-860; 1MM-STD-17 §7, §8.2): the
// `enabled` entries of `site_settings.locales`, read from `GET /public/v1/config` while the site
// is built. English is always built; a disabled locale gets no page, so its addresses are served
// the site's 404. Nothing ever redirects: the URL decides.
//
// A deployed build must not guess. When the config cannot be read, a production build fails.
// Any other build (development, the CI build that runs with no API behind the loopback address
// of .env.example) keeps every locale the code has, with a warning, so the browser tests and the
// Lighthouse budgets still find /pcm/ and /fr/.
import { BUILT_LOCALES, type SiteLocaleCode } from './language.ts';
import { readConfig } from './site-config.ts';

/** How long a build waits for the config before treating it as unreadable. */
export const CONFIG_TIMEOUT_MS = 10_000;

export interface BuildLocalesInput {
  /** `PUBLIC_API_URL`. */
  apiUrl: string | undefined;
  /** `process.env.NODE_ENV`: Astro sets `production` for every `astro build`. */
  nodeEnv: string | undefined;
  fetch?: typeof globalThis.fetch;
  warn?: (message: string) => void;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Whether this build is one that is deployed: a production build against an API that is not on
 * this machine. `astro build` always runs as production, so the API's address tells a deploy
 * (the environment's API) from a local or CI build (the loopback API of .env.example).
 */
export function isDeployBuild(apiUrl: string | undefined, nodeEnv: string | undefined): boolean {
  if (nodeEnv !== 'production') return false;
  try {
    return !LOOPBACK.has(new URL(apiUrl ?? '').hostname);
  } catch {
    // No address, or not one: a production build that cannot read the config, so it fails.
    return true;
  }
}

/**
 * The locales a build makes, English first and in the code's order: English, and each built
 * locale the config marks enabled. Null when the answer is not a config.
 */
export function enabledLocales(answer: unknown): SiteLocaleCode[] | null {
  const config = readConfig(answer);
  if (!config) return null;
  const enabled = new Set(config.locales.filter((l) => l.enabled).map((l) => l.code));
  return BUILT_LOCALES.filter((code) => code === 'en' || enabled.has(code));
}

/** Reads the config and answers the build's locales; see the file comment for a failure. */
export async function loadBuildLocales(input: BuildLocalesInput): Promise<SiteLocaleCode[]> {
  const { apiUrl, nodeEnv, fetch = globalThis.fetch, warn = console.warn } = input;
  let problem: string;
  try {
    const url = new URL('/public/v1/config', apiUrl).href;
    const res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS),
    });
    if (!res.ok) problem = `GET /public/v1/config answered ${res.status}`;
    else {
      const locales = enabledLocales(await res.json());
      if (locales) return locales;
      problem = 'GET /public/v1/config did not answer a config';
    }
  } catch (error) {
    problem = `GET /public/v1/config failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (isDeployBuild(apiUrl, nodeEnv)) {
    throw new Error(`The website's locales are unknown, so the build stops (${problem}).`);
  }
  warn(`site: ${problem}; building every locale (${BUILT_LOCALES.join(', ')}). Not for deploy.`);
  return [...BUILT_LOCALES];
}

// One read per build: every page and getStaticPaths share it. Kept on globalThis because Astro
// may load this module in more than one chunk of the same build.
const CACHE = Symbol.for('1minitman.site.buildLocales');
type Cached = { key: string; locales: Promise<SiteLocaleCode[]> };

/** The build's locales, read once (memoised per API address). */
export function buildLocales(apiUrl: string | undefined): Promise<SiteLocaleCode[]> {
  const store = globalThis as typeof globalThis & { [CACHE]?: Cached };
  const key = apiUrl ?? '';
  if (store[CACHE]?.key !== key) {
    store[CACHE] = {
      key,
      locales: loadBuildLocales({ apiUrl, nodeEnv: process.env.NODE_ENV }),
    };
  }
  return store[CACHE].locales;
}

/** getStaticPaths of a `[locale]` page: the built locales other than English (at the root). */
export const localeParams = (locales: readonly SiteLocaleCode[]) =>
  locales.filter((code) => code !== 'en').map((locale) => ({ params: { locale } }));

/**
 * The locales a page names in its hreflang alternates and its language switcher: those it is
 * written in (all, or English only for 404 and /sw-kill) that this build makes.
 */
export const pageLocales = (
  written: readonly SiteLocaleCode[],
  built: readonly SiteLocaleCode[],
): SiteLocaleCode[] => built.filter((code) => written.includes(code));
