import { myVerificationRoute, withdrawFaceRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { Router } from '../../../platform/http/router';
import type { VerificationStore } from '../infrastructure/verification-store';

// `/v1` PM4 (MOD-06-API-06, P-0416; plan §4.1, rule 21; TRX-225): what the member's verification
// holds, and withdrawing biometric consent (`M+`: a sign-in within the re-auth window).

export interface VerificationRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  verification?: VerificationStore;
  /**
   * Run once the withdrawal has committed, never inside it: the entitlement cache is cleared and
   * `entitlements.changed` reaches the member's sockets [TR §8.3]. A failure is logged; the
   * withdrawal stands, and the cache rebuilds on its next read.
   */
  afterWithdraw?: (memberId: string) => Promise<void>;
  logger?: Logger;
}

export const mountVerificationRoutes = (router: Router, deps: VerificationRoutesDeps): Router => {
  const need = () => {
    if (!deps.verification) throw new ProblemError('dependency_unavailable');
    return deps.verification;
  };
  const member = deps.guards.requireMember();
  router.on('GET', '/me/verification', member);
  router.on('DELETE', '/me/verification/face', member, deps.guards.requireRecentAuth());

  router.openapi(myVerificationRoute, async (c) =>
    c.json((await need().mine(currentMember(c).memberId)) as never, 200),
  );

  router.openapi(withdrawFaceRoute, async (c) => {
    const { memberId } = currentMember(c);
    await need().withdrawFace(memberId);
    try {
      await deps.afterWithdraw?.(memberId);
    } catch (error) {
      deps.logger?.warn('after-withdrawal step failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return c.body(null, 204);
  });

  return router;
};
