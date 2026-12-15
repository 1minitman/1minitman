import {
  newsletterConfirmRoute,
  newsletterPreferencesRoute,
  newsletterSignupRoute,
  newsletterUnsubscribeRoute,
} from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { publicFormPipeline, publicTokenPipeline, type PublicFormDeps } from '../../public-forms';
import { looksLikeAddress } from '../domain/tokens';
import type { NewsletterStore } from '../infrastructure/newsletter-store';

/** The form key of the sign-up in the pipeline and in `exempt_forms` (not exempt). */
export const NEWSLETTER_FORM = 'newsletter';

export interface NewsletterRoutesDeps {
  forms: PublicFormDeps;
  /** Absent (tests of other surfaces, the document emitter): every route answers 503. */
  store?: NewsletterStore;
}

/** The newsletter on `/public/v1` (MOD-11-API-07, P-0559; TRX-344; [WEB W36]). */
export const mountNewsletterRoutes = (router: Router, deps: NewsletterRoutesDeps) => {
  const store = () => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };
  router.use(
    '/newsletter',
    ...publicFormPipeline(deps.forms, NEWSLETTER_FORM, { decoy: () => ({ status: 'submitted' }) }),
  );
  for (const path of [
    '/newsletter/confirm',
    '/newsletter/preferences',
    '/newsletter/unsubscribe',
  ]) {
    router.use(path, ...publicTokenPipeline(deps.forms, NEWSLETTER_FORM));
  }

  router.openapi(newsletterSignupRoute, async (c) => {
    const body = c.req.valid('json');
    if (!looksLikeAddress(body.email)) {
      throw new ProblemError('validation', {
        errors: [{ path: 'email', code: 'invalid_format', message: 'Not an e-mail address' }],
      });
    }
    await store().signup({
      email: body.email,
      topics: body.topics,
      locale: body.locale,
      consentTextVersion: body.consent_text_version,
      sourcePage: body.source_page,
      campaignCode: body.campaign_code,
      src: body.src,
    });
    return c.json({ status: 'submitted' as const }, 202);
  });

  router.openapi(newsletterConfirmRoute, async (c) =>
    c.json(await store().confirm(c.req.valid('json').token), 200),
  );

  router.openapi(newsletterPreferencesRoute, async (c) => {
    const { token, topics, locale, consent_text_version } = c.req.valid('json');
    return c.json(
      await store().preferences(token, {
        topics,
        locale,
        consentTextVersion: consent_text_version,
      }),
      200,
    );
  });

  router.openapi(newsletterUnsubscribeRoute, async (c) =>
    c.json(await store().unsubscribe(c.req.valid('json').token), 200),
  );
};
