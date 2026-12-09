import type { Context } from 'hono';
import { currentAdmin } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';

// The hand-off of an admin config change to the MOD-01 approval engine (MOD-02-API-05, -06): the
// signed-in admin asks, with the caller's details as this request's audit context has them.

export type ApprovalRequester = Pick<ApprovalEngine, 'request'>;

/** Files the request; returns the 202 body, or throws the engine's refusal as a problem. */
export const requestApproval = async (
  c: Context<AppEnv>,
  approvals: ApprovalRequester,
  input: { action: string; targetId: string | null; change: unknown },
  body: { reason: string; approver_id?: string | undefined },
): Promise<ReturnType<typeof approvalAccepted>> => {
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
    {
      ...input,
      reason: body.reason,
      ...(body.approver_id ? { approverId: body.approver_id } : {}),
    },
  );
  if (!result.ok) {
    throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
  }
  return approvalAccepted(result);
};
