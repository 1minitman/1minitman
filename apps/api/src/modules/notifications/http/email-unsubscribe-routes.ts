import { emailUnsubscribeRoute, emailUnsubscribeStatusRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { Context } from 'hono';
import type { AppEnv } from '../../../platform/http/context';
import { enforceRateLimit, rateLimit, type RateLimits } from '../../../platform/rate-limit';
import { unsubscribeTokenHash, type EmailUnsubscribe } from '../infrastructure/member-preferences';

// The member e-mail unsubscribe under /public/v1 (P-0560; TRX-386; GAP-MOD11-06, settled by
// TRX-021; rulings of api-coordinator, 17 Dec 2026). No session: the link's token is the only
// credential. Both posts count under two policies (P-0610, TRX-395, GAP-MOD11-82): first
// `public.unsubscribe.ip`, a loose ceiling per hashed caller address that a mail provider's shared
// addresses stay under; then, once the token is read, `public.unsubscribe.token`, 10 a minute per
// link, every well-formed token alike, known or not, so a refusal says nothing about the link.
// The request log keeps the route template only, never the query string, so the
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
  const ceiling = rateLimit(deps.rateLimits, 'public.unsubscribe.ip');
  router.on('POST', '/email/unsubscribe', ceiling);
  router.on('POST', '/email/unsubscribe/status', ceiling);
  // The account scope is used for the unsubscribe token (a link stands for one member and
  // category): its SHA-256 is the identity, hashed again by the limiter, under a key that carries
  // the policy name, so it never meets a real account's counter.
  const perToken = (c: Context<AppEnv>, token: string) =>
    enforceRateLimit(
      c,
      deps.rateLimits,
      'public.unsubscribe.token',
      unsubscribeTokenHash(token).toString('hex'),
    );

  router.openapi(emailUnsubscribeRoute, async (c) => {
    // The website page posts JSON. An RFC 8058 one-click posts `List-Unsubscribe=One-Click` as a
    // form (multipart/form-data or urlencoded, which the form validator has checked) to the link,
    // which carries the token. Any other media type was answered 415 before this handler.
    let token = c.req.valid('query').token;
    if (mediaType(c.req.header('content-type')) === 'application/json') {
      const body = c.req.valid('json');
      token = 'token' in body ? body.token : undefined;
    }
    if (token === undefined) throw missingToken();
    const refused = await perToken(c, token);
    if (refused) return refused as never;
    const state = await need().unsubscribe(token);
    if (!state) throw new ProblemError('not_found');
    c.header('Cache-Control', 'no-store');
    return c.json(state, 200);
  });
  router.openapi(emailUnsubscribeStatusRoute, async (c) => {
    const { token } = c.req.valid('json');
    const refused = await perToken(c, token);
    if (refused) return refused as never;
    const state = await need().status(token);
    if (!state) throw new ProblemError('not_found');
    c.header('Cache-Control', 'no-store');
    return c.json(state, 200);
  });
  return router;
};
