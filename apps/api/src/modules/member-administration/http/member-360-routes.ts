import type { Member360Tab } from '@1minitman/contracts';
import {
  adminMember360AuditRoute,
  adminMember360BillingRoute,
  adminMember360ConnectionsRoute,
  adminMember360ConsentsRoute,
  adminMember360DataRequestsRoute,
  adminMember360DevicesRoute,
  adminMember360MediaRoute,
  adminMember360NotificationsRoute,
  adminMember360PromptsRoute,
  adminMember360ProfileRoute,
  adminMember360Route,
  adminMember360SafetyRoute,
  adminMember360SupportRoute,
  adminMember360TimelineRoute,
  adminMember360VerificationRoute,
  MEMBER_360_TAB_PERMISSIONS,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { auditContextFrom } from '../../admin-access';
import type {
  AdminAuditContext,
  ClearedViews,
  Member360Reads,
} from '../application/member-360-ports';
import {
  VIEW_FLAGS,
  VIEW_PERMISSIONS,
  type Member360Part,
  type TabView,
} from '../domain/member-360';

// `/admin/v1` Member 360 (MOD-05-API-03a; plan §4.1, §4.3 rules 1–3, 5–7, [ADM A10]): the
// header and overview, and the tabs profile, media, prompts, verification, devices, consents and
// audit; MOD-05-API-03b (TRX-218): billing, safety, connections, notifications, support, data
// requests and the timeline.

export interface Member360RoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): each route refuses with 503 after its guard. */
  reads?: Member360Reads;
}

const unwiredReads: Member360Reads = {
  overview: () => Promise.reject(new ProblemError('dependency_unavailable')),
  tab: () => Promise.reject(new ProblemError('dependency_unavailable')),
};

const contextOf = (c: Context<AppEnv>, permissionKey: string) =>
  auditContextFrom(c, { permissionKey }) as AdminAuditContext;

export const mountMember360Routes = (router: Router, deps: Member360RoutesDeps): Router => {
  const reads = deps.reads ?? unwiredReads;

  // P-1042 (TRX-818): what a part shows beyond its tab's permission (`TabView`: the whole data
  // requests under `privacy.requests`, the members behind blocks under `cases.read`, …) is cleared
  // by the same guard pipeline as a route of that permission, step-up included (rule 1;
  // `privacy.requests` is `requires_reauth`), never by holding it alone. A refused check leaves
  // the flag off and the tab answers without the extra; an outage answers 503 as a guard would.
  // The read then matches the member against the permission's scopes (rule 2).
  const clearedViews = async (
    c: Context<AppEnv, string>,
    part: Member360Part,
  ): Promise<ClearedViews> => {
    const cleared: (keyof TabView)[] = [];
    for (const flag of VIEW_FLAGS[part] ?? []) {
      let passed = false;
      const guard = deps.guards.requireAdmin(VIEW_PERMISSIONS[flag], { scoped: true });
      const refusal = await guard(c, () => {
        passed = true;
        return Promise.resolve();
      });
      if (passed) cleared.push(flag);
      else if (refusal instanceof Response && refusal.status === 503) {
        throw new ProblemError('dependency_unavailable');
      }
    }
    return cleared;
  };

  // Rule 1 through the pipeline; `scoped`: a country- or city-scoped grant passes the guard and
  // the member is matched against the admin's `users.read` scopes in the read (rule 2), 404
  // outside them.
  router.on('GET', '/members/:id', deps.guards.requireAdmin('users.read', { scoped: true }));
  router.openapi(adminMember360Route, async (c) => {
    const { id } = c.req.valid('param');
    const result = await reads.overview({
      context: contextOf(c, 'users.read'),
      memberId: id,
      cleared: await clearedViews(c, 'overview'),
    });
    if (!result.ok) throw new ProblemError(result.code);
    return c.json(result.value, 200);
  });

  const tabs = [
    ['profile', adminMember360ProfileRoute],
    ['media', adminMember360MediaRoute],
    ['prompts', adminMember360PromptsRoute],
    ['verification', adminMember360VerificationRoute],
    ['devices', adminMember360DevicesRoute],
    ['consents', adminMember360ConsentsRoute],
    ['audit', adminMember360AuditRoute],
    ['billing', adminMember360BillingRoute],
    ['safety', adminMember360SafetyRoute],
    ['connections', adminMember360ConnectionsRoute],
    ['notifications', adminMember360NotificationsRoute],
    ['support', adminMember360SupportRoute],
    ['data-requests', adminMember360DataRequestsRoute],
    ['timeline', adminMember360TimelineRoute],
  ] as const;

  for (const [tab, route] of tabs) {
    const permission = MEMBER_360_TAB_PERMISSIONS[tab];
    router.on('GET', `/members/:id/${tab}`, deps.guards.requireAdmin(permission, { scoped: true }));
    // One handler for every tab: the route's own schema types the answer it documents.
    router.openapi(route as typeof adminMember360ProfileRoute, async (c) => {
      const { id } = c.req.valid('param');
      const { section, cursor } = c.req.valid('query');
      const result = await reads.tab({
        context: contextOf(c, permission),
        memberId: id,
        tab: tab as Member360Tab,
        cleared: await clearedViews(c, tab),
        ...(section ? { section } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (!result.ok) throw new ProblemError(result.code);
      return c.json(result.value as never, 200);
    });
  }

  return router;
};
