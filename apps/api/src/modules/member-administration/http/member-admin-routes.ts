import { adminMemberRevealRoute } from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { auditContextFrom, type AuditContext } from '../../admin-access';
import type { RowReveals } from '../application/member-360-ports';
import { PII_READ_PERMISSION, type MemberReveals } from '../application/reveal';

// `/admin/v1` member administration (MOD-05; plan §4.1, §4.3 rules 1–3, 7). MOD-05-API-01: the
// PII reveal; MOD-05-API-03a: the row-level reveal.

export interface MemberAdminRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the route refuses with 503 after its guard. */
  reveals?: MemberReveals;
  /**
   * MOD-05-API-03a: the row-level reveal (a device's `last_ip`, a consent record's `ip` and
   * `user_agent`) on the same route. Absent, a request naming a row answers 503.
   */
  rowReveals?: RowReveals;
}

const unwiredReveals: MemberReveals = {
  reveal: () => Promise.reject(new ProblemError('dependency_unavailable')),
};

const unwiredRowReveals: RowReveals = {
  reveal: () => Promise.reject(new ProblemError('dependency_unavailable')),
};

export const mountMemberAdminRoutes = (router: Router, deps: MemberAdminRoutesDeps): Router => {
  const reveals = deps.reveals ?? unwiredReveals;
  const rowReveals = deps.rowReveals ?? unwiredRowReveals;

  // Rule 1 through the pipeline: `users.pii.read` held now, IP allowed, step-up within the window
  // (its `requires_reauth` flag). `scoped`: a country- or city-scoped grant passes the guard and
  // the member is matched against those scopes in the transaction (rule 2), 404 outside them.
  // No `Idempotency-Key`: a replay store would keep the values the answer carries.
  router.on(
    'POST',
    '/members/:id/pii/reveal',
    deps.guards.requireAdmin(PII_READ_PERMISSION, { scoped: true }),
  );

  router.openapi(adminMemberRevealRoute, async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const context = auditContextFrom(c, {
      permissionKey: PII_READ_PERMISSION,
      reason: body.reason,
    }) as Extract<AuditContext, { actorKind: 'admin' }>;
    // MOD-05-API-03a: a `target` names one of the member's devices or consent records.
    const result =
      'target' in body
        ? await rowReveals.reveal({
            context,
            memberId: id,
            request: { target: body.target, fields: body.fields } as Parameters<
              RowReveals['reveal']
            >[0]['request'],
          })
        : await reveals.reveal({ context, memberId: id, fields: body.fields });
    if (!result.ok) throw new ProblemError(result.code);
    // Rule 3: nothing on the way may keep the values (coordinator, 12 Dec 2026).
    c.header('Cache-Control', 'no-store');
    return c.json(result.value, 200);
  });

  return router;
};
