// Admin edge (TRX-009, GAP-MOD01-01, MOD-01-API-01). Runs on the route `<admin host>/admin/v1*`
// in front of the console's Pages project, so the console calls its own origin and the
// SameSite=Strict, host-only session cookie is sent. It forwards the request to the API with:
//   X-Admin-Edge  the shared secret the API's admin edge gate checks (ADMIN_EDGE_SECRET);
//   X-Real-IP     the caller's address: on a same-zone subrequest Cloudflare sets the origin's
//                 CF-Connecting-IP from it, so the API still sees the real client.
// The API host must be in the same zone as the admin host for the second point to hold.
// Nothing is cached, nothing is logged, and the response (Set-Cookie included) passes through.

const PREFIX = '/admin/v1';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) {
      return new Response(null, { status: 404 });
    }
    if (!env.API_ORIGIN || !env.ADMIN_EDGE_SECRET) {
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
    headers.set('X-Real-IP', callerIp);
    headers.set('X-Forwarded-Host', url.host);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    return fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });
  },
};
