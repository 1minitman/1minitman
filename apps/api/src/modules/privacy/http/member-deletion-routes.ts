import { cancelDeletionRoute, requestDeletionRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { MemberDeletion } from '../application/member-deletion';
import { DELETION_ROUTE_STATUSES, KEEP_ROUTE_STATUSES } from '../domain/deletions';

// `POST /v1/me/deletion` and `DELETE /v1/me/deletion` (MOD-16-API-04; plan rules 13–17; TRX-407;
// coordinator rulings of 16 Dec 2026). The request is `M+` (re-auth within the window) and needs
// an `Idempotency-Key` (ruling Q8); its guard lets suspended and banned members through so the
// database answers them `deletion_state` (they ask through a privacy request instead). Neither
// route logs anything of the request: the reasons and the note stay in the row.

export interface MemberDeletionRoutesDeps {
  guards: MemberGuards;
  idempotency: IdempotencyStore;
  /** Absent: both routes answer 503 after their guard. */
  deletion?: MemberDeletion;
}

export const mountMemberDeletionRoutes = (
  router: Router,
  deps: MemberDeletionRoutesDeps,
): Router => {
  const need = () => {
    if (!deps.deletion) throw new ProblemError('dependency_unavailable');
    return deps.deletion;
  };
  router.on(
    'POST',
    '/me/deletion',
    deps.guards.requireMember({ allow: DELETION_ROUTE_STATUSES }),
    deps.guards.requireRecentAuth(),
    idempotent(deps.idempotency),
  );
  router.on('DELETE', '/me/deletion', deps.guards.requireMember({ allow: KEEP_ROUTE_STATUSES }));

  router.openapi(requestDeletionRoute, async (c) => {
    const deletion = need();
    const body = c.req.valid('json');
    const scheduledFor = await deletion.request(currentMember(c), {
      reasons: body.reasons,
      reasonNote: body.reason_note ?? null,
      storyOptIn: body.story_opt_in,
    });
    return c.json({ scheduled_for: scheduledFor.toISOString() }, 201);
  });

  router.openapi(cancelDeletionRoute, async (c) => {
    await need().keep(currentMember(c).memberId);
    return c.body(null, 204);
  });

  return router;
};
