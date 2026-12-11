// Location echo (MOD-00-OPS-followup-location-headers, P-0340; GAP-MOD01-32, GAP-MOD01-58).
// Staging only, behind the website's Access application, off by default (envs/staging,
// location_echo_edge). It answers with the visitor-location headers a request still carries after
// Cloudflare's transforms, beside Cloudflare's own view of the caller (request.cf), so
// scripts/edge-location-spoof-test.mjs can tell whether a forged header survives the edge.
// Transform Rules run before Workers, so this sees what the origin would see.
//
// Nothing else is echoed: no other request header, no cookie, no address.

/** The visitor-location headers Cloudflare documents ("Add visitor location headers"). */
export const LOCATION_HEADERS = [
  'cf-ipcountry',
  'cf-ipcity',
  'cf-ipcontinent',
  'cf-iplatitude',
  'cf-iplongitude',
  'cf-region',
  'cf-region-code',
  'cf-metro-code',
  'cf-postal-code',
  'cf-timezone',
];

/** The matching fields of request.cf, Cloudflare's own view of the caller. */
export const CF_FIELDS = [
  'country',
  'city',
  'continent',
  'latitude',
  'longitude',
  'region',
  'regionCode',
  'metroCode',
  'postalCode',
  'timezone',
];

/** What the echo answers: only the listed headers and request.cf fields, null when absent. */
export const echo = (request) => ({
  headers: Object.fromEntries(LOCATION_HEADERS.map((name) => [name, request.headers.get(name)])),
  cf: Object.fromEntries(CF_FIELDS.map((field) => [field, request.cf?.[field] ?? null])),
});

export default {
  async fetch(request) {
    if (request.method !== 'GET')
      return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    return new Response(JSON.stringify(echo(request)), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex',
      },
    });
  },
};
