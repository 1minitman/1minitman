import { publicCareerApplyRoute } from '@1minitman/contracts/routes';
import { randomInt } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { publicFormPipeline, type PublicFormDeps } from '../../public-forms';
import type { ApplyStore } from '../infrastructure/apply-store';

// `POST /public/v1/careers/{id}/apply` (MOD-15-API-09 part a, P-0859; TRX-633; [WEB W30]; MOD-15
// rule 20). The public form pipeline runs first (`careers_apply`: bot check, `public.forms`, the
// form token, the maintenance gate); then migration 0260's definer. Answers the reference only.

export interface ApplyRouteDeps {
  forms: PublicFormDeps;
  /** Absent when the store is not wired: the route answers 503 after the pipeline. */
  store?: ApplyStore;
}

/** The honeypot's 202 body, shaped like the route's own: a `J-n` reference. */
const decoy = () => ({ reference: `J-${randomInt(100_001, 1_000_000)}` });

export const mountCareerApplyRoutes = (router: Router, deps: ApplyRouteDeps) => {
  router.use('/careers/:id/apply', ...publicFormPipeline(deps.forms, 'careers_apply', { decoy }));
  router.openapi(publicCareerApplyRoute, async (c) => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    const body = c.req.valid('json');
    const { reference } = await deps.store.apply(
      {
        jobId: c.req.valid('param').id,
        fullName: body.full_name,
        email: body.email,
        cvUploadId: body.cv_upload_id,
        consentFutureRoles: body.consent_future_roles,
        locale: body.locale,
        ...(body.phone ? { phone: body.phone } : {}),
        ...(body.current_location ? { currentLocation: body.current_location } : {}),
        ...(body.links ? { links: body.links } : {}),
        ...(body.cover_note ? { coverNote: body.cover_note } : {}),
        ...(body.right_to_work ? { rightToWork: body.right_to_work } : {}),
        ...(body.heard_from ? { heardFrom: body.heard_from } : {}),
      },
      c.get('logger'),
    );
    c.header('Cache-Control', 'no-store');
    return c.json({ reference }, 202);
  });
  return router;
};
