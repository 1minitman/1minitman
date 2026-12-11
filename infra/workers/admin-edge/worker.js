// Admin edge (TRX-009, GAP-MOD01-01, MOD-01-API-01). Runs on the route `<admin host>/admin/v1*`
// in front of the console's Pages project, so the console calls its own origin and the
// SameSite=Strict, host-only session cookie is sent. It forwards the request to the API with:
//   X-Admin-Edge      the shared secret the API's admin edge gate checks (ADMIN_EDGE_SECRET);
//   X-Origin-Secret   the secret the API's origin lock checks (ORIGIN_SHARED_SECRET). The zone's
//                     Transform Rule that adds it to API requests does not run on this Worker's
//                     same-zone subrequest (MOD-01-OPS-followup-admin-edge-origin-secret), so
//                     without it every forwarded request was refused with 404;
//   X-Real-IP and     the caller's address. On a same-zone subrequest Cloudflare sets the origin's
//   CF-Connecting-IP  CF-Connecting-IP from X-Real-IP (Cloudflare, "HTTP headers", "CF-Connecting-
//                     IP in Worker subrequests"); the API takes the client address from
//                     CF-Connecting-IP and nowhere else (originLock), so both carry the caller's;
//   X-Admin-Edge-     the caller's country from `request.cf.country`, which Cloudflare's edge
//   Country           derives itself (TRX-185, GAP-MOD01-58). Cloudflare does not document dropping
//                     a client's own CF-IPCountry, so the admin API reads only this header; any copy
//                     the client sent is removed first, and with no edge country it stays unset.
// The API host must be in the same zone as the admin host for the address to hold.
// Nothing is cached, nothing is logged, and the response (Set-Cookie included) passes through.

const PREFIX = '/admin/v1';
const COUNTRY_HEADER = 'X-Admin-Edge-Country';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) {
      return new Response(null, { status: 404 });
    }
    if (!env.API_ORIGIN || !env.ADMIN_EDGE_SECRET || !env.ORIGIN_SHARED_SECRET) {
      return new Response(null, { status: 503 });
    }
    // Without the caller's address every admin would share one, which breaks the allow-list,
    // the alerts and the per-address sign-in limit: refuse rather than forward.
    const callerIp = request.headers.get('CF-Connecting-IP');
    if (!callerIp) {
      return new Response(null, { status: 503 });
    }
    const target = new URL(url.pathname + url.search, env.API_ORIGIN);
    const headers = new Headers(request.headers);
    headers.set('X-Admin-Edge', env.ADMIN_EDGE_SECRET);
    headers.set('X-Origin-Secret', env.ORIGIN_SHARED_SECRET);
    headers.set('X-Real-IP', callerIp);
    headers.set('CF-Connecting-IP', callerIp);
    headers.set('X-Forwarded-Host', url.host);
    headers.delete(COUNTRY_HEADER);
    const country = request.cf?.country;
    if (typeof country === 'string' && country !== '') headers.set(COUNTRY_HEADER, country);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    return fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });
  },
};
