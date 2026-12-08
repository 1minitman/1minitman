import type { AdminAuthPorts } from '../../../platform/auth/admin';
import type { AdminStreamFilter } from '../../../platform/realtime';

/** The event that sends a tab whose session has ended to sign-in ([ADM §1.6], rule 20). */
export const SESSION_REVOKED_EVENT = 'session.revoked';

export interface AdminStreamFilterDeps {
  ports: Pick<AdminAuthPorts, 'status' | 'permission' | 'scope'>;
  /** Whether the session is live now (not revoked, idle or past its absolute end). */
  sessionLive: (sessionId: string) => Promise<boolean>;
}

/**
 * Who receives an admin stream event (MOD-01-API-05c). The database decides, never the event:
 *
 * - `session.revoked` is published once to an admin's channel after any path that ends sessions;
 *   it reaches only the tabs whose own session has ended, so the other tabs stay.
 * - Other events addressed to one admin (`permission: null`) reach that admin's live tabs.
 * - A session that ends by time (idle or absolute end) is not announced: the console's own
 *   timers and its next request (`session_expired`) cover it.
 * - Events for every admin need a live session, an active account and the permission in global
 *   scope. Scope dimensions on events (GAP-MOD01-20) are not matched yet, so a scoped holder
 *   receives none: fail closed, as the pipeline does for a route that forgets scope.
 */
export const createAdminStreamFilter = ({
  ports,
  sessionLive,
}: AdminStreamFilterDeps): AdminStreamFilter => ({
  async canReceive(principal, event) {
    const live = await sessionLive(principal.sessionId);
    if (event.type === SESSION_REVOKED_EVENT) return event.permission === null && !live;
    if (!live) return false;
    if (event.permission === null) return true;
    const input = {
      principal,
      permission: event.permission,
      scoped: false,
      request: { method: 'GET', path: '/stream', headers: new Headers(), ip: '' },
    };
    for (const check of [ports.status, ports.permission, ports.scope]) {
      if (!(await check(input)).allow) return false;
    }
    return true;
  },
  // The tab leaves for sign-in: the stream ends once the event is written.
  isLast: (event) => event.type === SESSION_REVOKED_EVENT,
});
