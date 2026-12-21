import {
  adminIpRuleCreateRoute,
  adminIpRuleListRoute,
  adminIpRulePatchRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  type ApprovalEngine,
  type AuditContext,
} from '../../admin-access';
import {
  IP_LISTS_PERMISSION,
  IP_RULE_CREATE_ACTION,
  IP_RULE_REMOVE_ACTION,
  IP_RULE_UPDATE_ACTION,
  type IpRuleCreateChange,
  type IpRuleReads,
} from '../infrastructure/ip-rules';

// IP allow and deny rules on `/admin/v1` (MOD-17-API-04, P-0773; TRX-548; MOD-17 plan §4.1, rules
// 1–5 and 9; [ADM A32]). Reading needs `network.read`; each change is an approval request under
// `security.ip_lists` (its reason and step-up flags), with an `Idempotency-Key`; ip-rules.ts checks
// and executes it.

const READ_PERMISSION = 'network.read';

export interface IpRuleRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the routes answer 503 after their guard. */
  reads?: IpRuleReads;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

type Request = Parameters<Pick<ApprovalEngine, 'request'>['request']>;

const ask = async (c: Context<AppEnv>, deps: IpRuleRoutesDeps, body: Request[1]) => {
  if (!deps.approvals) throw new ProblemError('dependency_unavailable');
  const admin = currentAdmin(c);
  const context = auditContextFrom(c, { permissionKey: IP_LISTS_PERMISSION }) as Extract<
    AuditContext,
    { actorKind: 'admin' }
  >;
  const result = await deps.approvals.request(
    {
      caller: {
        ip: context.ip ?? null,
        userAgent: context.userAgent ?? null,
        requestId: context.requestId,
      },
      adminId: admin.adminId,
      sessionId: admin.sessionId,
    },
    body,
  );
  if (!result.ok) throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
  return c.json(approvalAccepted(result), 202);
};

export const mountIpRuleRoutes = (router: Router, deps: IpRuleRoutesDeps): Router => {
  router.on('GET', '/network/ip-rules', deps.guards.requireAdmin(READ_PERMISSION));
  for (const method of ['POST', 'PATCH'] as const) {
    router.on(
      method,
      method === 'POST' ? '/network/ip-rules' : '/network/ip-rules/:id',
      deps.guards.requireAdmin(IP_LISTS_PERMISSION),
      idempotent(deps.idempotency),
    );
  }

  const reads = () => {
    if (!deps.reads) throw new ProblemError('dependency_unavailable');
    return deps.reads;
  };

  router.openapi(adminIpRuleListRoute, async (c) => {
    const query = c.req.valid('query');
    return c.json(await reads().list(query), 200);
  });

  router.openapi(adminIpRuleCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const cidr = await reads().canonical(body.cidr);
    if (!cidr) {
      throw new ProblemError('validation', {
        errors: [
          {
            path: 'cidr',
            code: 'invalid_format',
            message: 'A network in CIDR form with no host bits set',
          },
        ],
      });
    }
    const change: IpRuleCreateChange = {
      cidr,
      list: body.list,
      scope: body.scope,
      label: body.label ?? null,
      reason: body.reason,
      expires_at: body.expires_at ? new Date(body.expires_at).toISOString() : null,
      detection_id: null,
      ...(body.confirm_lockout !== undefined ? { confirm_lockout: body.confirm_lockout } : {}),
    };
    return ask(c, deps, {
      action: IP_RULE_CREATE_ACTION,
      // The new rule's own id: the approval targets it, and the duplicate check skips it.
      targetId: crypto.randomUUID(),
      change,
      reason: body.reason,
      ...(body.approver_id ? { approverId: body.approver_id } : {}),
    });
  });

  router.openapi(adminIpRulePatchRoute, async (c) => {
    const id = c.req.valid('param').id.toLowerCase();
    const body = c.req.valid('json');
    if (!(await reads().get(id))) throw new ProblemError('not_found');
    const confirm =
      body.confirm_lockout !== undefined ? { confirm_lockout: body.confirm_lockout } : {};
    const approver = body.approver_id ? { approverId: body.approver_id } : {};
    if (body.remove === true) {
      return ask(c, deps, {
        action: IP_RULE_REMOVE_ACTION,
        targetId: id,
        change: { remove: true, ...confirm },
        reason: body.reason,
        ...approver,
      });
    }
    return ask(c, deps, {
      action: IP_RULE_UPDATE_ACTION,
      targetId: id,
      change: {
        ...(body.expires_at ? { expires_at: new Date(body.expires_at).toISOString() } : {}),
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...confirm,
      },
      reason: body.reason,
      ...approver,
    });
  });

  return router;
};
