import {
  adminDetectionDismissRoute,
  adminDetectionListRoute,
  adminDetectionProposeRoute,
  adminNetworkResponseListRoute,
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
import type { DetectionStore } from '../infrastructure/detections';
import {
  IP_RULE_CREATE_ACTION,
  type IpRuleCreateChange,
  type IpRuleReads,
} from '../infrastructure/ip-rules';

// Detections and responses on `/admin/v1` (MOD-17-API-04, second part, P-0781; TRX-556; plan
// §4.1, rules 1, 2 and 7). Viewing needs `network.read`; proposing and dismissing need
// `network.respond` with a reason (rule 1). A proposal files the response's own approval request
// (an IP rule, or MOD-02's rate-limit change); its approver must hold that response's permission
// (rule 2). The executors link the detection (detections.ts).

const READ = 'network.read';
const RESPOND = 'network.respond';

export interface DetectionRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the routes answer 503 after their guard. */
  detections?: DetectionStore;
  ipRules?: IpRuleReads;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

type Request = Parameters<Pick<ApprovalEngine, 'request'>['request']>;

const ask = async (c: Context<AppEnv>, deps: DetectionRoutesDeps, body: Request[1]) => {
  if (!deps.approvals) throw new ProblemError('dependency_unavailable');
  const admin = currentAdmin(c);
  const context = auditContextFrom(c, { permissionKey: RESPOND }) as Extract<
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

export const mountDetectionRoutes = (router: Router, deps: DetectionRoutesDeps): Router => {
  router.on('GET', '/network/detections', deps.guards.requireAdmin(READ));
  router.on('GET', '/network/responses', deps.guards.requireAdmin(READ));
  for (const action of ['propose', 'dismiss']) {
    router.on(
      'POST',
      `/network/detections/:id/${action}`,
      deps.guards.requireAdmin(RESPOND),
      idempotent(deps.idempotency),
    );
  }

  const store = () => {
    if (!deps.detections || !deps.ipRules) throw new ProblemError('dependency_unavailable');
    return { detections: deps.detections, ipRules: deps.ipRules };
  };

  router.openapi(adminDetectionListRoute, async (c) =>
    c.json(await store().detections.list(c.req.valid('query')), 200),
  );

  router.openapi(adminNetworkResponseListRoute, async (c) =>
    c.json(await store().detections.responses(c.req.valid('query')), 200),
  );

  router.openapi(adminDetectionProposeRoute, async (c) => {
    const { detections, ipRules } = store();
    const id = c.req.valid('param').id.toLowerCase();
    const body = c.req.valid('json');
    const detection = await detections.get(id);
    if (!detection) throw new ProblemError('not_found');
    const approver = body.approver_id ? { approverId: body.approver_id } : {};
    if (body.type === 'rate_limit') {
      const { type: _type, reason, approver_id: _approver, policy_key, ...fields } = body;
      return ask(c, deps, {
        action: 'security.rate_limit.update',
        targetId: policy_key,
        change: { ...fields, detection_id: id },
        reason,
        ...approver,
      });
    }
    // An IP rule answers only a detection of an IP prefix: the rule is that prefix.
    const cidr =
      detection.subject_kind === 'ip_prefix'
        ? await ipRules.canonical(detection.subject_value)
        : null;
    if (!cidr) {
      throw new ProblemError('validation', {
        errors: [
          {
            path: 'type',
            code: 'not_allowed',
            message: 'An IP rule answers only a detection of an IP prefix',
          },
        ],
      });
    }
    const change: IpRuleCreateChange = {
      cidr,
      list: body.type === 'block_ip' ? 'deny' : 'allow',
      scope: body.scope,
      label: body.label ?? null,
      reason: body.reason,
      expires_at: body.expires_at ? new Date(body.expires_at).toISOString() : null,
      detection_id: id,
      ...(body.confirm_lockout !== undefined ? { confirm_lockout: body.confirm_lockout } : {}),
    };
    return ask(c, deps, {
      action: IP_RULE_CREATE_ACTION,
      // The new rule's id (ip-rules.ts): the approval targets it.
      targetId: crypto.randomUUID(),
      change,
      reason: body.reason,
      ...approver,
    });
  });

  router.openapi(adminDetectionDismissRoute, async (c) => {
    const { detections } = store();
    const { reason } = c.req.valid('json');
    const admin = currentAdmin(c);
    const result = await detections.dismiss(
      auditContextFrom(c, { permissionKey: RESPOND, reason }),
      c.req.valid('param').id.toLowerCase(),
      admin.adminId,
    );
    if (!result.ok) throw new ProblemError(result.code);
    return c.json(result.value, 200);
  });

  return router;
};
