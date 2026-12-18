import { publicFormTokenRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { PublicFormDeps } from './pipeline';

/** `GET /public/v1/forms/{form_key}/token` (MOD-14-API-05, P-0554; TRX-339; GAP-MOD14-27). */
export const mountFormTokenRoute = (
  router: Router,
  deps: Pick<PublicFormDeps, 'siteConfig' | 'tokens' | 'timings' | 'now'>,
) => {
  router.openapi(publicFormTokenRoute, async (c) => {
    if (!deps.tokens) throw new ProblemError('dependency_unavailable');
    const { form_key: form } = c.req.valid('param');
    // Rule 14: paused with its form in maintenance, as the form itself is (websiteFormGuard).
    const gate = await deps.siteConfig.formGate(form);
    if (!gate.open) {
      throw new ProblemError('maintenance', {
        retry_after_seconds: gate.retryAfterSeconds,
        detail: 'Website forms are paused for maintenance.',
      });
    }
    const now = (deps.now ?? Date.now)();
    const { minSubmitSeconds, tokenTtlSeconds } = await deps.timings();
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        token: deps.tokens.issue(form, now),
        expires_at: new Date(now + tokenTtlSeconds * 1000).toISOString(),
        not_before: new Date(now + minSubmitSeconds * 1000).toISOString(),
      },
      200,
    );
  });
};
