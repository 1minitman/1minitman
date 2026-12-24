import {
  publicContactRoute,
  publicInvestorContactRoute,
  publicSafetyReportRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { randomInt } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { ipPrefix } from '../../../platform/observability';
import { clientIp } from '../../../platform/rate-limit';
import { overFormLimit, publicFormPipeline, type PublicFormDeps } from '../../public-forms';
import { submit, type ContactDeps, type SubmissionInput } from '../application/submit';

// `POST /public/v1/contact` and `POST /public/v1/safety-reports` (MOD-14-API-07, P-0565; TRX-350;
// MOD-14 plan §4.1 lines 218–219, rules 13–22; rulings of api-coordinator, 15 Dec 2026). The public
// form pipeline runs first: the safety report stays open in maintenance (exempt_forms) and is never
// refused for volume (`overLimit: 'flag'`: held, not lost). Both answer the reference only.

export interface ContactRouteDeps {
  forms: PublicFormDeps;
  /** Absent when the store is not wired: both routes answer 503 after the pipeline. */
  contact?: ContactDeps;
}

/**
 * The honeypot's 202 body, shaped like the routes' own `{reference}`: a reference shaped like the
 * sequence's (`contact_public_ref_seq` starts at 100001).
 */
const decoy = (prefix: 'W' | 'SR') => () => ({
  reference: `${prefix}-${randomInt(100_001, 1_000_000)}`,
});

const run = async (
  c: Context<AppEnv>,
  deps: ContactRouteDeps,
  input: Omit<SubmissionInput, 'ipPrefix' | 'held'>,
) => {
  if (!deps.contact) throw new ProblemError('dependency_unavailable');
  const { reference } = await submit(
    deps.contact,
    // Rule 21: only the truncated address is kept.
    { ...input, ipPrefix: ipPrefix(clientIp(c)), held: overFormLimit(c) },
    c.get('logger'),
  );
  return c.json({ reference }, 202);
};

export const mountContactRoutes = (router: Router, deps: ContactRouteDeps) => {
  router.use('/contact', ...publicFormPipeline(deps.forms, 'contact', { decoy: decoy('W') }));
  router.use(
    '/safety-reports',
    ...publicFormPipeline(deps.forms, 'safety_report', {
      decoy: decoy('SR'),
      overLimit: 'flag',
    }),
  );

  router.openapi(publicContactRoute, async (c) => {
    const body = c.req.valid('json');
    return run(c, deps, {
      form: 'contact',
      kind: body.kind,
      ...(body.topic ? { topic: body.topic } : {}),
      name: body.name,
      email: body.email,
      message: body.message,
      ...(body.extra ? { extra: body.extra } : {}),
      uploadIds: body.upload_ids ?? [],
      locale: body.locale,
      ...(body.source_page ? { sourcePage: body.source_page } : {}),
    });
  });

  router.openapi(publicSafetyReportRoute, async (c) => {
    const body = c.req.valid('json');
    const extra = {
      ...(body.who ? { who: body.who } : {}),
      ...(body.when ? { when: body.when } : {}),
    };
    return run(c, deps, {
      form: 'safety',
      kind: 'safety',
      safetyCategory: body.category,
      message: body.details,
      ...(body.email ? { email: body.email } : {}),
      extra,
      uploadIds: body.upload_ids ?? [],
      locale: body.locale,
      ...(body.source_page ? { sourcePage: body.source_page } : {}),
    });
  });

  // MOD-15-API-09 part b (P-0913, TRX-688; [WEB §5.5]): an investor enquiry, a contact submission
  // of kind `investor` for the IR inbox; the organisation in `company`, the rest sealed.
  router.use(
    '/investor-contact',
    ...publicFormPipeline(deps.forms, 'investor_contact', { decoy: decoy('W') }),
  );
  router.openapi(publicInvestorContactRoute, async (c) => {
    const body = c.req.valid('json');
    c.header('Cache-Control', 'no-store');
    return run(c, deps, {
      form: 'investor',
      kind: 'investor',
      name: body.name,
      email: body.email,
      company: body.organisation,
      message: body.message,
      extra: {
        investor_type: body.investor_type,
        ...(body.role ? { role: body.role } : {}),
        ...(body.cheque_range ? { cheque_range: body.cheque_range } : {}),
        ...(body.heard_from ? { heard_from: body.heard_from } : {}),
      },
      uploadIds: [],
      locale: body.locale,
      sourcePage: '/investors/contact',
    });
  });
};
