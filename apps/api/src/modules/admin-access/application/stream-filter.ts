import type { AdminAuthPorts } from '../../../platform/auth/admin';
import type {
  AdminEventScope,
  AdminEventScopeRule,
  AdminStreamFilter,
} from '../../../platform/realtime';
import type { Scope } from '../domain/scope';

/** The event that sends a tab whose session has ended to sign-in ([ADM §1.6], rule 20). */
export const SESSION_REVOKED_EVENT = 'session.revoked';

/**
 * One module's read rule, as its REST reads apply it: whether `scopes` (the admin's grants of the
 * event's permission) cover the row the event is about (P-1236, TRX-1010).
 */
export type AdminStreamScopeRule = (
  scopes: readonly Scope[],
  target: AdminEventScope,
  adminId: string,
  permission: string,
) => boolean;

/** The rules the modules hand in at start-up; a rule not given matches only global holders. */
export type AdminStreamScopeRules = Partial<Record<AdminEventScopeRule, AdminStreamScopeRule>>;

export interface AdminStreamFilterDeps {
  ports: Pick<AdminAuthPorts, 'status' | 'permission'>;
  /** Whether the session is live now (not revoked, idle or past its absolute end). */
  sessionLive: (sessionId: string) => Promise<boolean>;
  /** The scopes an admin holds a permission in (`adminScopes`); none when it is not held. */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  scopeRules?: AdminStreamScopeRules;
}

/**
 * Who receives an admin stream event (MOD-01-API-05c). The database decides, never the event:
 *
 * - `session.revoked` is published once to an admin's channel after any path that ends sessions;
 *   it reaches only the tabs whose own session has ended, so the other tabs stay.
 * - Other events addressed to one admin (`permission: null`) reach that admin's live tabs.
 * - A session that ends by time (idle or absolute end) is not announced: the console's own
 *   timers and its next request (`session_expired`) cover it.
 * - Events for every admin need a live session, an active account and the permission. A global
 *   holder receives every one. A scoped holder receives one when the module's own read rule
 *   (`scope.rule`, P-1236) says their scopes cover the row, the same answer its REST read gives,
 *   read from the database at each event so a removed grant stops events at once. An event with
 *   no scope, or a rule no module gave, reaches global holders only (fail closed, GAP-MOD01-20).
 */
export const createAdminStreamFilter = ({
  ports,
  sessionLive,
  scopesOf,
  scopeRules = {},
}: AdminStreamFilterDeps): AdminStreamFilter => ({
  async canReceive(principal, event) {
    const live = await sessionLive(principal.sessionId);
    if (event.type === SESSION_REVOKED_EVENT) return event.permission === null && !live;
    if (!live) return false;
    if (event.permission === null) return true;
    const input = {
      principal,
      permission: event.permission,
      scoped: true,
      request: { method: 'GET', path: '/stream', headers: new Headers(), ip: '' },
    };
    for (const check of [ports.status, ports.permission]) {
      if (!(await check(input)).allow) return false;
    }
    const scopes = await scopesOf(principal.adminId, event.permission);
    if (scopes.length === 0) return false;
    if (scopes.some((scope) => scope.kind === 'global')) return true;
    const rule = event.scope ? scopeRules[event.scope.rule] : undefined;
    if (!event.scope || !rule) return false;
    return rule(scopes, event.scope, principal.adminId, event.permission);
  },
  // The tab leaves for sign-in: the stream ends once the event is written.
  isLast: (event) => event.type === SESSION_REVOKED_EVENT,
});
