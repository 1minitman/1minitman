// Service worker of the public website (W38). Minimal on purpose.
//
// What it keeps: the offline page of each locale with the files it needs, the legal pages (once
// they exist), the site's fingerprinted assets as they are used, and the help articles a visitor
// has opened. What it never keeps: anything that is not a GET, anything from another origin,
// any address with a query string, and every path outside that short list (so no form response,
// no /get, no /t/*, no tokenised page, and no help page other than an article). A navigation
// that fails falls back to the saved copy of that page, or to the offline page.
//
// Updates: a new version takes over at once and serves the next navigation, and drops what the
// last version stored. /sw-kill removes the worker from one device; to remove it from every
// device, deploy the build with `serviceWorker({ remove: true })` (docs/USAGE.md).
// The two constants below are filled in by integrations/service-worker.mjs at build time.
const VERSION = '__VERSION__';
const PRECACHE = JSON.parse('__PRECACHE__');

const SHELL = `shell-${VERSION}`;
const ASSETS = `assets-${VERSION}`;
const HELP = 'help';
/** Kept across versions: the settings the pages hand the worker. */
const SETTINGS = 'settings';
const HELP_LIMIT_KEY = '/__settings/help-limit';
/**
 * Help articles kept per device; the oldest go first. The pages read `help_cache_limit` from
 * GET /public/v1/config (remote config `site.help_cache_limit`, TRX-170) and post it here
 * (MOD-02-WEB-02); until one has, the coordinator default (GAP-MOD00-56 (h)).
 */
const DEFAULT_HELP_LIMIT = 50;
/** No upper bound here: the API holds the key's bounds, and its maximum may be raised (GAP-MOD02-60). */
const HELP_LIMIT_MIN = 1;
const LOCALES = ['pcm', 'fr'];
const KILL_PATH = '/sw-kill';

/** '' for English, '/pcm' or '/fr' for the others. */
function localePrefix(pathname) {
  const first = pathname.split('/')[1];
  return LOCALES.includes(first) ? `/${first}` : '';
}

/**
 * A help article: /help/{category}/{slug}, in any locale. Not the help index, a category page,
 * the search, or the safety report form (/help/report), which must never open from a saved copy.
 */
function isHelpArticle(pathname) {
  const parts = pathname.slice(localePrefix(pathname).length).split('/').filter(Boolean);
  return (
    parts.length === 3 && parts[0] === 'help' && parts[1] !== 'report' && parts[1] !== 'search'
  );
}

/** /sw-kill, as the host serves it: with or without the closing slash. */
function isKillPage(pathname) {
  return pathname === KILL_PATH || pathname === `${KILL_PATH}/`;
}

/** Only a complete, same-origin answer is stored: never a partial (206) or an opaque one. */
function storable(response) {
  return response.status === 200 && response.type === 'basic' && !response.redirected;
}

/** What the worker does with a request: 'navigate', 'asset', or 'ignore' (the browser handles it). */
function route(request) {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return 'ignore';
  if (isKillPage(url.pathname) || url.pathname === '/sw.js') return 'ignore';
  // The page that removes the worker must not depend on it for its own files.
  if (request.referrer && isKillPage(new URL(request.referrer).pathname)) return 'ignore';
  if (request.mode === 'navigate') return 'navigate';
  // Fingerprinted files never change under the same name; the rest of the list is the shell.
  if (
    url.search === '' &&
    (url.pathname.startsWith('/_astro/') || PRECACHE.includes(url.pathname))
  ) {
    return 'asset';
  }
  return 'ignore';
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  // Everything an earlier version stored goes, except the help articles the visitor has read.
  const keep = [SHELL, ASSETS, HELP, SETTINGS];
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names.filter((name) => !keep.includes(name)).map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

/** A saved page, whether its address was stored with or without the closing slash. */
async function savedPage(pathname) {
  const other = pathname.endsWith('/') ? pathname.slice(0, -1) : `${pathname}/`;
  return (await caches.match(pathname)) ?? (await caches.match(other));
}

/** A whole number of at least 1, or null. */
function validLimit(value) {
  return Number.isSafeInteger(value) && value >= HELP_LIMIT_MIN ? value : null;
}

async function helpLimit() {
  // Read without opening, so no empty settings cache is made before a page has sent a limit.
  const saved = await caches.match(HELP_LIMIT_KEY, { cacheName: SETTINGS });
  const value = saved ? validLimit(Number(await saved.text())) : null;
  return value ?? DEFAULT_HELP_LIMIT;
}

async function keepHelpArticle(pathname, response) {
  const cache = await caches.open(HELP);
  await cache.put(pathname, response);
  const keys = await cache.keys();
  const limit = await helpLimit();
  await Promise.all(
    keys.slice(0, Math.max(0, keys.length - limit)).map((key) => cache.delete(key)),
  );
}

// A page sends the help-article limit it read from the config; anything else is ignored. Only
// pages of this site can message the worker. A lower limit applies at the next article kept.
self.addEventListener('message', (event) => {
  const limit = event.data?.type === 'help-limit' ? validLimit(event.data.limit) : null;
  if (limit === null) return;
  event.waitUntil(
    caches.open(SETTINGS).then((cache) => cache.put(HELP_LIMIT_KEY, new Response(String(limit)))),
  );
});

async function navigate(request) {
  const url = new URL(request.url);
  try {
    const response = await fetch(request);
    if (url.search === '' && isHelpArticle(url.pathname) && storable(response)) {
      await keepHelpArticle(url.pathname, response.clone());
    }
    return response;
  } catch {
    const saved = await savedPage(url.pathname);
    if (saved) return saved;
    // A locale the build left out (P-1084) has no offline page: the English one serves.
    const offline =
      (await savedPage(`${localePrefix(url.pathname)}/offline`)) ?? (await savedPage('/offline'));
    return offline ?? Response.error();
  }
}

async function asset(request) {
  const saved = await caches.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (storable(response)) {
    const cache = await caches.open(ASSETS);
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const kind = route(event.request);
  if (kind === 'navigate') event.respondWith(navigate(event.request));
  else if (kind === 'asset') event.respondWith(asset(event.request));
});
