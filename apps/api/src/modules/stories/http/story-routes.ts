import {
  publicStoryPartnerTokenRoute,
  publicStorySubmissionRoute,
} from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { ipPrefix } from '../../../platform/observability';
import { clientIp, enforceRateLimit } from '../../../platform/rate-limit';
import { publicFormPipeline, publicTokenPipeline, type PublicFormDeps } from '../../public-forms';
import { decoyReference, type StoryStore } from '../infrastructure/story-store';

// `POST /public/v1/stories/submissions` and `POST /public/v1/stories/confirm` (MOD-15-API-09 part
// b, P-0913; TRX-688; [WEB W27], [WEB §3.12]). The share runs the public form pipeline
// (`story_submission`: bot check, `public.forms`, the form token, the maintenance gate); the
// partner's link the token pipeline (`public.forms`, as the waitlist's confirmation). Then
// migration 0261's definers. P-1179 (GAP-MOD15-30): up to 3 photos, only with the photos consent.

export const STORY_FORM = 'story_submission';

/**
 * P-1051 (TRX-827): story shares per caller address a day. Each share mails both partners, at
 * addresses the sender typed, so it is counted once the share is valid, before anything is sent.
 */
export const STORY_PARTNER_MAIL_POLICY = 'stories.partner_mail';

export interface StoryRouteDeps {
  forms: PublicFormDeps;
  /** Absent when the store is not wired: both routes answer 503 after the pipeline. */
  store?: StoryStore;
}

const photoRefusal = (message: string) =>
  new ProblemError('validation', {
    errors: [{ path: 'photo_ids', code: 'not_allowed', message }],
  });

/** The honeypot's 202 body, shaped like the route's own: a `W-n` reference. */
const decoy = () => ({ reference: decoyReference() });

export const mountStoryRoutes = (router: Router, deps: StoryRouteDeps) => {
  const store = () => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };
  router.use('/stories/submissions', ...publicFormPipeline(deps.forms, STORY_FORM, { decoy }));
  router.use('/stories/confirm', ...publicTokenPipeline(deps.forms, STORY_FORM));

  router.openapi(publicStorySubmissionRoute, async (c) => {
    const body = c.req.valid('json');
    const photoIds = body.photo_ids ?? [];
    // P-1179 (coordinator, 28 Dec 2026): photos without the photos consent are refused, never
    // dropped; each photo once.
    if (photoIds.length > 0 && !body.consents.photos) {
      throw photoRefusal('Photos need the photos consent');
    }
    if (new Set(photoIds).size !== photoIds.length) throw photoRefusal('A photo is listed twice');
    const stories = store();
    const refused = await enforceRateLimit(c, deps.forms.rateLimits, STORY_PARTNER_MAIL_POLICY);
    if (refused) return refused as never;
    const { reference } = await stories.share(
      {
        partner1Name: body.partner1_name,
        partner1Email: body.partner1_email,
        partner2Name: body.partner2_name,
        partner2Email: body.partner2_email,
        city: body.city,
        howYouMet: body.how_you_met,
        consents: {
          text: body.consents.text,
          photos: body.consents.photos,
          firstNames: body.consents.first_names,
          social: body.consents.social,
        },
        photoIds,
        locale: body.locale,
        // MOD-14 rule 21: only the truncated address is kept.
        ipPrefix: ipPrefix(clientIp(c)),
      },
      c.get('logger'),
    );
    c.header('Cache-Control', 'no-store');
    return c.json({ reference }, 202);
  });

  router.openapi(publicStoryPartnerTokenRoute, async (c) => {
    const body = c.req.valid('json');
    const status = await store().partnerToken(body.token, body.action);
    c.header('Cache-Control', 'no-store');
    return c.json({ status }, 200);
  });
  return router;
};
