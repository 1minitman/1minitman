import { emailUnsubscribeRoute, emailUnsubscribeStatusRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { EmailUnsubscribe } from '../infrastructure/member-preferences';

// The member e-mail unsubscribe under /public/v1 (P-0560; TRX-386; GAP-MOD11-06, settled by
// TRX-021; rulings of api-coordinator, 17 Dec 2026). No session: the link's token is the only
// credential. Both posts count under `public.forms` (the website forms' limit, per hashed address);
// GAP-MOD11-82 holds the separate one-click policy that must exist before links are sent
// (GAP-MOD11-07). The request log keeps the route template only, never the query string, so the
// token of a one-click post is not logged (MOD-11 rule 23).

export interface EmailUnsubscribeDeps {
  rateLimits: RateLimits;
  /** Absent (documents, tests of other modules): the routes refuse with 503. */
  unsubscribe?: EmailUnsubscribe;
}

const mediaType = (header: string | undefined) =>
  (header ?? '').split(';')[0]!.trim().toLowerCase();

const missingToken = () =>
  new ProblemError('validation', {
    errors: [{ path: 'token', code: 'required', message: 'The unsubscribe token is missing' }],
  });

export const mountEmailUnsubscribeRoutes = (router: Router, deps: EmailUnsubscribeDeps): Router => {
  const need = () => {
    if (!deps.unsubscribe) throw new ProblemError('dependency_unavailable');
    return deps.unsubscribe;
  };
  const limit = rateLimit(deps.rateLimits, 'public.forms');
  router.on('POST', '/email/unsubscribe', limit);
  router.on('POST', '/email/unsubscribe/status', limit);

  router.openapi(emailUnsubscribeRoute, async (c) => {
    // The website page posts JSON; an RFC 8058 one-click posts a form, the token in the link.
    // The website page posts JSON. An RFC 8058 one-click posts `List-Unsubscribe=One-Click` as a
    // form (multipart/form-data or urlencoded, which the form validator has checked) to the link,
    // which carries the token. Any other media type was answered 415 before this handler.
    let token = c.req.valid('query').token;
    if (mediaType(c.req.header('content-type')) === 'application/json') {
      const body = c.req.valid('json');
      token = 'token' in body ? body.token : undefined;
    }
    if (token === undefined) throw missingToken();
    const state = await need().unsubscribe(token);
    if (!state) throw new ProblemError('not_found');
    c.header('Cache-Control', 'no-store');
    return c.json(state, 200);
  });
  router.openapi(emailUnsubscribeStatusRoute, async (c) => {
    const state = await need().status(c.req.valid('json').token);
    if (!state) throw new ProblemError('not_found');
    c.header('Cache-Control', 'no-store');
    return c.json(state, 200);
  });
  return router;
};
