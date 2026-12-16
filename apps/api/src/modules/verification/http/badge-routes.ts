import {
  badgeFixRoute,
  badgeOverviewRoute,
  badgeStatusRoute,
  badgeSubmitRoute,
  vibeSuggestionsRoute,
  vibesPutRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { BadgeStore } from '../infrastructure/badge-store';
import type { SubmissionStore } from '../infrastructure/submission-store';

// `/v1` B0 and B7 (MOD-06-API-02, P-0410, TRX-221; plan §4.1): the overview, the member's vibes
// and their suggestions. MOD-06-API-05 (P-0415, TRX-224): submit, status and fix; submit and fix
// replay through `Idempotency-Key`. Active and restricted members (the default guard); submit
// refuses a restricted one itself (403 `restricted`).

export interface BadgeRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  badge?: BadgeStore;
  /** Absent: submit, status and fix answer 503. */
  submission?: SubmissionStore;
  idempotency: IdempotencyStore;
}

export const mountBadgeRoutes = (router: Router, deps: BadgeRoutesDeps): Router => {
  const need = () => {
    if (!deps.badge) throw new ProblemError('dependency_unavailable');
    return deps.badge;
  };
  const member = deps.guards.requireMember();
  router.on('GET', '/badge', member);
  router.on(['GET', 'PUT'], ['/me/vibes', '/me/vibes/suggestions'], member);
  router.on('GET', '/badge/status', member);
  router.on('POST', ['/badge/submit', '/badge/fix'], member, idempotent(deps.idempotency));
  const submission = () => {
    if (!deps.submission) throw new ProblemError('dependency_unavailable');
    return deps.submission;
  };

  router.openapi(badgeOverviewRoute, async (c) =>
    c.json((await need().overview(currentMember(c).memberId)) as never, 200),
  );
  router.openapi(vibesPutRoute, async (c) =>
    c.json((await need().putVibes(currentMember(c).memberId, c.req.valid('json'))) as never, 200),
  );
  router.openapi(vibeSuggestionsRoute, async (c) =>
    c.json((await need().vibeSuggestions(currentMember(c).memberId)) as never, 200),
  );
  router.openapi(badgeSubmitRoute, async (c) =>
    c.json((await submission().submit(currentMember(c).memberId)) as never, 200),
  );
  router.openapi(badgeStatusRoute, async (c) =>
    c.json((await submission().status(currentMember(c).memberId)) as never, 200),
  );
  router.openapi(badgeFixRoute, async (c) =>
    c.json((await submission().fix(currentMember(c).memberId)) as never, 200),
  );
  return router;
};
