import { createRoute } from '@hono/zod-openapi';
import { RedirectEventsBatchSchema } from '../schemas/redirect-events';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/get` and QR redirect counts (MOD-15-API-10, P-0852; TRX-626, TRX-639; GAP-MOD15-13; rule 21).
// Server to server: the website's edge signs each batch with the edge secret, so the route takes no
// session, cookie, Origin or form token, and no per-visitor limit applies (the signature and its
// 300-second window are the gate). The two signature headers are read by the handler and described
// here, not declared as request headers: no browser sends them, so CORS stays as it is.

export const redirectEventsRoute = createRoute({
  method: 'post',
  path: '/redirect-events',
  tags: ['Website'],
  summary: 'Record /get and QR redirect counts (edge only)',
  description:
    'The website edge posts its `/get` and QR counts by UTC day and dimension; each row adds its `hits` to the day’s counter (`web_redirects_daily`). Signed (TRX-639): `x-edge-timestamp` (unix seconds) and `x-edge-signature: sha256=<hex HMAC-SHA256(edge secret, timestamp + "." + raw body)>`. The signature is checked over the raw bytes before the body is read: a missing, malformed or wrong signature, or a timestamp more than 300 s from the API clock, is 401 `unauthenticated`, the same answer whichever check failed; a signed body that is not JSON is 400. 503 `dependency_unavailable` while the edge secret is not set. No row may carry an IP, an agent or any other field (422; rule 21), and the route sets no cookie.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    body: {
      content: { 'application/json': { schema: RedirectEventsBatchSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses('unauthenticated', 'bad_request', 'validation', 'dependency_unavailable'),
    204: { description: 'Counted. `Cache-Control: no-store`.' },
  },
});
