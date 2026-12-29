import {
  adminAbuseRuleCreateRoute,
  adminAbuseRuleDraftTestRoute,
  adminAbuseRuleHitsRoute,
  adminAbuseRuleListRoute,
  adminAbuseRulePatchRoute,
  adminAbuseRuleTestRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import type { RequestApproval, SafetyRules } from '../application/rules';
import { RULES_MANAGE } from '../domain/rules';

// `/admin/v1/abuse-rules` A17 (MOD-09-API-09, P-0498; plan §4.1, rules 28–31; [ADM A17];
// TRX-287). Reads and the test panel under `cases.read`; changes under `abuse_rules.manage`, always
// as approval requests (202). The test panel is limited per admin (`admin.abuse_rule_test`,
// migration 0107; GAP-MOD09-62).

export const ABUSE_RULE_TEST_POLICY = 'admin.abuse_rule_test';
const CASES_READ = 'cases.read';

export interface RuleRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  rateLimits: RateLimits;
  /** Absent: every route answers 503. */
  rules?: SafetyRules;
  /** The MOD-01 approval engine; absent, changes answer 503. */
  approvals?: Pick<ApprovalEngine, 'request'>;
}

export const mountRuleRoutes = (router: Router, deps: RuleRoutesDeps): Router => {
  const read = deps.guards.requireAdmin(CASES_READ);
  const manage = deps.guards.requireAdmin(RULES_MANAGE);
  router.on('GET', ['/abuse-rules', '/abuse-rules/:id/hits'], read);
  router.on(
    'POST',
    ['/abuse-rules/test', '/abuse-rules/:id/test'],
    read,
    rateLimit(deps.rateLimits, ABUSE_RULE_TEST_POLICY),
  );
  router.on('POST', '/abuse-rules', manage, idempotent(deps.idempotency));
  router.on('PATCH', '/abuse-rules/:id', manage, requireIfMatch(), idempotent(deps.idempotency));

  const service = (): SafetyRules => {
    if (!deps.rules) throw new ProblemError('dependency_unavailable');
    return deps.rules;
  };
  const asker =
    (c: Context<AppEnv>): RequestApproval =>
    async (input) => {
      const approvals = deps.approvals;
      if (!approvals) throw new ProblemError('dependency_unavailable');
      const admin = currentAdmin(c);
      const context = auditContextFrom(c, { permissionKey: 'approvals.request' });
      const caller =
        context.actorKind === 'admin'
          ? {
              ip: context.ip ?? null,
              userAgent: context.userAgent ?? null,
              requestId: context.requestId,
            }
          : { ip: null, userAgent: null };
      const result = await approvals.request(
        { caller, adminId: admin.adminId, sessionId: admin.sessionId },
        input,
      );
      if (!result.ok) {
        throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
      }
      return approvalAccepted(result);
    };

  router.openapi(adminAbuseRuleListRoute, async (c) => {
    const rules = service();
    return c.json((await rules.list(c.req.valid('query'))) as never, 200);
  });

  router.openapi(adminAbuseRuleHitsRoute, async (c) => {
    const rules = service();
    return c.json((await rules.hits(c.req.valid('param').id, c.req.valid('query'))) as never, 200);
  });

  router.openapi(adminAbuseRuleTestRoute, async (c) => {
    const rules = service();
    const id = c.req.valid('param').id;
    const { counts, ...result } = await rules.test(id, c.req.valid('json'));
    await rules.recordTest(auditContextFrom(c, { permissionKey: CASES_READ }), id, counts);
    return c.json(result as never, 200);
  });

  // GAP-MOD09-90 (P-1205, TRX-979): the new-rule form's dry run. The audit row has no target.
  router.openapi(adminAbuseRuleDraftTestRoute, async (c) => {
    const rules = service();
    const { counts, ...result } = await rules.testDraft(c.req.valid('json'));
    await rules.recordTest(auditContextFrom(c, { permissionKey: CASES_READ }), null, counts);
    return c.json(result as never, 200);
  });

  router.openapi(adminAbuseRuleCreateRoute, async (c) => {
    const rules = service();
    return c.json((await rules.create(c.req.valid('json'), asker(c))) as never, 202);
  });

  router.openapi(adminAbuseRulePatchRoute, async (c) => {
    const rules = service();
    const id = c.req.valid('param').id;
    // Rule 28: the change names the version it read; an approval overtaken later is refused too.
    if (expectedVersion(c) !== String(await rules.version(id))) {
      throw new ProblemError('precondition_failed', {
        detail: 'The rule changed since it was read.',
      });
    }
    return c.json((await rules.update(id, c.req.valid('json'), asker(c))) as never, 202);
  });

  return router;
};
