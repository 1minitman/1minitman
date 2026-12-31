import type { Context } from 'hono';
import { currentAdmin } from '../../../platform/auth/admin';
import type { AppEnv } from '../../../platform/http/context';
import { clientIp } from '../../../platform/rate-limit';
import type { AuditContext } from '../infrastructure/audit-writer';
import { inetOrNull } from '../../../platform/inet';

/** The longest user agent kept in the log; longer ones are cut, never refused. */
const USER_AGENT_MAX = 512;

/**
 * The audit context of an admin request: the signed-in admin and session, the route's
 * permission, the address the edge passed on, the user agent and the request id (rule 37).
 * Call it in a handler behind `requireAdmin`.
 */
export const auditContextFrom = (
  c: Context<AppEnv>,
  authority: { permissionKey: string; reason?: string; approvalId?: string },
): AuditContext => {
  const admin = currentAdmin(c);
  const ip = clientIp(c);
  return {
    actorKind: 'admin',
    adminId: admin.adminId,
    sessionId: admin.sessionId,
    permissionKey: authority.permissionKey,
    reason: authority.reason,
    approvalId: authority.approvalId,
    // `inet` refuses anything else; an unparseable address is left out, not guessed (P-1355).
    ip: inetOrNull(ip) ?? undefined,
    userAgent: c.req.header('user-agent')?.slice(0, USER_AGENT_MAX),
    requestId: c.get('requestId'),
  };
};
