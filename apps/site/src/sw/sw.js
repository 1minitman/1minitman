// Service worker of the public website (W38). Minimal on purpose.
//
// What it keeps: the offline page of each locale with the files it needs, the legal pages (once
// they exist), the site's fingerprinted assets as they are used, and the help articles a visitor
// has opened. What it never keeps: anything that is not a GET, anything from another origin,
// anything with a query string, and every path outside that short list (so no form response,
// no /get, no /t/* and no tokenised page can be stored). A navigation that fails falls back to
// the saved copy of that page, or to the offline page.
//
// Updates: a new version takes over at once and serves the next navigation. /sw-kill removes it.
// The two constants below are filled in by integrations/service-worker.mjs at build time.
const VERSION = '__VERSION__';
const PRECACHE = JSON.parse('__PRECACHE__');

const SHELL = `shell-${VERSION}`;
const ASSETS = 'assets';
const HELP = 'help';
const LOCALES = ['pcm', 'fr'];

/** '' for English, '/pcm' or '/fr' for the others. */
const localePrefix = (pathname) => {
  const first = pathname.split('/')[1];
  return LOCALES.includes(first) ? `/${first}` : '';
};

/** A help article (not the help index, not the search). */
const isHelpArticle = (pathname) => {
  const path = pathname.slice(localePrefix(pathname).length);
  return path.startsWith('/help/') && !path.startsWith('/help/search');
};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith('shell-') && name !== SHELL)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

/** A saved page, whether its address was stored with or without the closing slash. */
async function savedPage(pathname) {
  const other = pathname.endsWith('/') ? pathname.slice(0, -1) : `${pathname}/`;
  const saved = (await caches.match(pathname)) ?? (await caches.match(other));
  // A copy that was fetched through a redirect cannot answer a navigation as it is.
  if (saved?.redirected) {
    return new Response(saved.body, {
      status: saved.status,
      statusText: saved.statusText,
      headers: saved.headers,
    });
  }
  return saved;
}

async function navigate(request, url) {
  try {
    const response = await fetch(request);
    if (response.ok && isHelpArticle(url.pathname)) {
      const cache = await caches.open(HELP);
      await cache.put(url.pathname, response.clone());
    }
    return response;
  } catch {
    const saved = await savedPage(url.pathname);
    if (saved) return saved;
    const offline = await savedPage(`${localePrefix(url.pathname)}/offline`);
    return offline ?? Response.error();
  }
}

async function asset(request) {
  const saved = await caches.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(ASSETS);
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname === '/sw-kill' || url.pathname === '/sw.js') return;

  if (request.mode === 'navigate') {
    event.respondWith(navigate(request, url));
  } else if (
    url.search === '' &&
    (url.pathname.startsWith('/_astro/') || PRECACHE.includes(url.pathname))
  ) {
    // Fingerprinted files never change under the same name; the rest of the list is the shell.
    event.respondWith(asset(request));
  }
});
