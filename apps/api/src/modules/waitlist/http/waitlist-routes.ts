import { WaitlistUnsubscribeTokenSchema } from '@1minitman/contracts';
import {
  waitlistConfirmRoute,
  waitlistJoinRoute,
  waitlistUnsubscribeLinkRoute,
  waitlistUnsubscribeRoute,
} from '@1minitman/contracts/routes';
import { createHash } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { enforceRateLimit, rateLimit } from '../../../platform/rate-limit';
import { looksLikeAddress } from '../../newsletter';
import { publicFormPipeline, publicTokenPipeline, type PublicFormDeps } from '../../public-forms';
import type { WaitlistStore } from '../infrastructure/waitlist-store';

/** The form key of the join in the pipeline and in `exempt_forms` (not exempt). */
export const WAITLIST_FORM = 'waitlist';

export interface WaitlistRoutesDeps {
  forms: PublicFormDeps;
  /** Absent (tests of other surfaces, the document emitter): every route answers 503. */
  store?: WaitlistStore;
  /** `PUBLIC_SITE_URL`: where the unsubscribe link's GET sends a person. Absent: 503. */
  siteUrl?: string;
}

const mediaType = (header: string | undefined) =>
  (header ?? '').split(';')[0]!.trim().toLowerCase();

/** The waitlist on `/public/v1` (MOD-15-API-08, P-0620; TRX-427; rule 18; [WEB W25]). */
export const mountWaitlistRoutes = (router: Router, deps: WaitlistRoutesDeps) => {
  const store = () => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };
  router.use(
    '/waitlist',
    ...publicFormPipeline(deps.forms, WAITLIST_FORM, { decoy: () => ({ status: 'submitted' }) }),
  );
  router.use('/waitlist/confirm', ...publicTokenPipeline(deps.forms, WAITLIST_FORM));

  router.openapi(waitlistJoinRoute, async (c) => {
    const body = c.req.valid('json');
    if (!looksLikeAddress(body.email)) {
      throw new ProblemError('validation', {
        errors: [{ path: 'email', code: 'invalid_format', message: 'Not an e-mail address' }],
      });
    }
    const status = await store().join({
      email: body.email,
      cityId: body.city_id,
      cityText: body.city_text,
      country: body.country,
      locale: body.locale,
      consentTextVersion: body.consent_text_version,
      marketingOptIn: body.marketing_opt_in,
      sourcePage: body.source_page,
      campaignCode: body.campaign_code,
      refCode: body.ref_code,
      src: body.src,
    });
    return c.json({ status }, 202);
  });

  router.openapi(waitlistConfirmRoute, async (c) => {
    await store().confirm(c.req.valid('json').token);
    return c.json({ status: 'received' as const }, 200);
  });

  // P-1178 (TRX-952; GAP-MOD15-24): leaving the list by the link in a waitlist e-mail, as the member
  // e-mail unsubscribe does (P-0560, P-0610, P-0612). No form pipeline: a one-click post comes from
  // a mail provider with no Origin. The same two limits as the member link's, the per-link one
  // counted for every well-formed token alike; the request log keeps the route template only, so
  // the token is not logged (MOD-11 rule 23).
  const ceiling = rateLimit(deps.forms.rateLimits, 'public.unsubscribe.ip');
  router.on(['GET', 'POST'], '/waitlist/unsubscribe', ceiling);
  router.openapi(waitlistUnsubscribeRoute, async (c) => {
    // The website page posts JSON; an RFC 8058 one-click posts `List-Unsubscribe=One-Click` as a
    // form to the link, which carries the token. Any other media type was answered 415.
    let token = c.req.valid('query').token;
    if (mediaType(c.req.header('content-type')) === 'application/json') {
      const body = c.req.valid('json');
      token = 'token' in body ? body.token : undefined;
    }
    if (token === undefined) {
      throw new ProblemError('validation', {
        errors: [{ path: 'token', code: 'required', message: 'The unsubscribe token is missing' }],
      });
    }
    const refused = await enforceRateLimit(
      c,
      deps.forms.rateLimits,
      'public.unsubscribe.token',
      createHash('sha256').update(`waitlist:${token}`).digest('hex'),
    );
    if (refused) return refused as never;
    await store().unsubscribe(token);
    c.header('Cache-Control', 'no-store');
    return c.json({ status: 'received' as const }, 200);
  });
  // The link a person opens: nothing changes; the website's page posts the choice. Every token
  // gets the same redirect; a malformed one is simply not passed on.
  router.openapi(waitlistUnsubscribeLinkRoute, (c) => {
    if (!deps.siteUrl) throw new ProblemError('dependency_unavailable');
    const page = new URL('/waitlist/unsubscribe', deps.siteUrl);
    const { token } = c.req.valid('query');
    if (token !== undefined && WaitlistUnsubscribeTokenSchema.safeParse(token).success) {
      page.searchParams.set('token', token);
    }
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect(page.toString(), 303);
  });
};
