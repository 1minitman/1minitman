import { waitlistConfirmRoute, waitlistJoinRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { looksLikeAddress } from '../../newsletter';
import { publicFormPipeline, publicTokenPipeline, type PublicFormDeps } from '../../public-forms';
import type { WaitlistStore } from '../infrastructure/waitlist-store';

/** The form key of the join in the pipeline and in `exempt_forms` (not exempt). */
export const WAITLIST_FORM = 'waitlist';

export interface WaitlistRoutesDeps {
  forms: PublicFormDeps;
  /** Absent (tests of other surfaces, the document emitter): every route answers 503. */
  store?: WaitlistStore;
}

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
};
