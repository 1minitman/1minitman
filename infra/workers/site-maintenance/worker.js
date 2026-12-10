// Website maintenance edge (MOD-02-WEB-02b, GAP-MOD00-56 (c), [WEB W39]). Runs only on the routes
// Terraform gives it: the site's form pages (`site_maintenance_paths`), none at launch. While
// GET /public/v1/config says maintenance is on, such a page answers a real 503 with
// `Retry-After` and the W39 page as its body; every other case passes through to Pages.
//
//   FORMS        JSON: route pattern → form name (e.g. {"example.org/contact*": "contact"}). A
//                form the config lists in `maintenance.exempt_forms` always passes (OD-32: the
//                safety report stays open).
//   CONFIG_URL   the API's GET /public/v1/config, read at most once a minute per edge location.
//   ORIGIN_SHARED_SECRET  sent as X-Origin-Secret on that read. The API's origin lock refuses any
//                request without it (404), and the zone's Transform Rule that adds it does not run
//                on a Worker's same-zone subrequest (found by MOD-01's item 6 walk for the admin
//                edge, P-0280). The caller's address goes as X-Real-IP and CF-Connecting-IP, which
//                the lock also needs.
//
// Fails open: when the config cannot be read, or says anything unexpected, the page is served
// as usual, so an API outage never takes a page down. The banner and the paused submit buttons
// (MOD-02-WEB-02) still tell the visitor; the API refuses the form itself (rule 13).

const DEFAULT_RETRY_AFTER = 60; // The config's edge life (TRX-021): the soonest a change is seen.
const PAGE_PATH = '/500'; // The one static W39 page; it serves 500 and 503 alike.
/** The site's security headers (`_headers`), copied from the W39 page onto the 503. */
const SECURITY_HEADERS = [
  'Content-Security-Policy',
  'Strict-Transport-Security',
  'X-Content-Type-Options',
  'X-Frame-Options',
  'Referrer-Policy',
  'Permissions-Policy',
  'Cross-Origin-Opener-Policy',
];

/** The pattern a URL matches, as Cloudflare routes do: host and path, `*` at the end only. */
export function matchedForm(url, forms) {
  const target = `${url.host}${url.pathname}`;
  for (const [pattern, form] of Object.entries(forms)) {
    const matches = pattern.endsWith('*')
      ? target.startsWith(pattern.slice(0, -1))
      : target === pattern;
    if (matches) return form;
  }
  return null;
}

/** Seconds until `until`, at least 1; the default when there is no end time or it has passed. */
export function retryAfter(until, now = Date.now()) {
  const end = until ? Date.parse(until) : Number.NaN;
  if (Number.isNaN(end) || end <= now) return DEFAULT_RETRY_AFTER;
  return Math.max(1, Math.ceil((end - now) / 1000));
}

/** The maintenance part of the config, or null when it cannot be read or makes no sense. */
async function maintenance(configUrl, secret, callerIp) {
  try {
    const headers = { Accept: 'application/json', 'X-Origin-Secret': secret };
    if (callerIp) {
      headers['X-Real-IP'] = callerIp;
      headers['CF-Connecting-IP'] = callerIp;
    }
    const response = await fetch(configUrl, {
      headers,
      cf: { cacheTtl: DEFAULT_RETRY_AFTER, cacheEverything: true },
    });
    if (!response.ok) return null;
    const body = await response.json();
    const state = body?.maintenance;
    if (typeof state?.enabled !== 'boolean' || !Array.isArray(state.exempt_forms)) return null;
    return state;
  } catch {
    return null;
  }
}

function parseForms(text) {
  try {
    const forms = JSON.parse(text ?? '{}');
    return forms && typeof forms === 'object' && !Array.isArray(forms) ? forms : {};
  } catch {
    return {};
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const form = matchedForm(url, parseForms(env.FORMS));
    if (!form || !env.CONFIG_URL || !env.ORIGIN_SHARED_SECRET) return fetch(request);

    const callerIp = request.headers.get('CF-Connecting-IP');
    const state = await maintenance(env.CONFIG_URL, env.ORIGIN_SHARED_SECRET, callerIp);
    if (!state?.enabled || state.exempt_forms.includes(form)) return fetch(request);

    // The W39 page from the site itself; a plain line if even that cannot be read.
    let body = 'Something on our side broke. Try again in a minute.';
    let type = 'text/plain; charset=utf-8';
    const headers = new Headers();
    try {
      // No redirect is followed: behind Access (staging) it would be the sign-in page.
      const page = await fetch(new URL(PAGE_PATH, url.origin), { redirect: 'manual' });
      if (page.status === 200) {
        body = await page.text();
        type = 'text/html; charset=utf-8';
        for (const name of SECURITY_HEADERS) {
          const value = page.headers.get(name);
          if (value) headers.set(name, value);
        }
      }
    } catch {
      // The plain line above.
    }
    headers.set('Content-Type', type);
    headers.set('Retry-After', String(retryAfter(state.until)));
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Robots-Tag', 'noindex');
    return new Response(request.method === 'HEAD' ? null : body, { status: 503, headers });
  },
};
