import { memberStatusRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { Logger } from '../../../platform/logger';
import type { MemberStatusService } from '../application/status';
import type { Presence } from '../domain/status';

// `PUT /v1/me/status` (D2; MOD-07-API-07, P-0433; rule 24).

export interface StatusRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the route answers 503. */
  status?: MemberStatusService;
  /**
   * Run once the status has committed, never inside it (P-0437): the live presence key and the
   * cached preference follow at once. A failure is logged; the saved status stands, and the next
   * heartbeat (or the cache's day) catches up.
   */
  afterSave?: (memberId: string, presence: Presence) => Promise<void>;
  logger?: Logger;
}

export const mountStatusRoutes = (router: Router, deps: StatusRoutesDeps): Router => {
  router.on('PUT', '/me/status', deps.guards.requireMember());
  router.openapi(memberStatusRoute, async (c) => {
    if (!deps.status) throw new ProblemError('dependency_unavailable');
    const { memberId } = currentMember(c);
    const input = c.req.valid('json');
    const saved = await deps.status.set(memberId, input);
    try {
      await deps.afterSave?.(memberId, input.presence);
    } catch (error) {
      deps.logger?.warn('live presence not updated after a status change', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return c.json(saved as never, 200);
  });
  return router;
};
