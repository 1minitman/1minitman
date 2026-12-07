// Public face of the module: other code imports from here, never from inner folders.
// MOD-01 admin access and governance. MOD-01-API-01: the console-to-API routing of TRX-009 (the
// edge gate lives in platform/auth/admin-edge.ts) and the session cookie, issued and verified.
import type { Environment } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import type { AdminRequest, AdminSessionResult } from '../../platform/auth/admin';
import { isWellFormedToken } from './domain/session';
import { readSessionToken } from './infrastructure/session-cookie';
import { createAdminSessionStore, type AdminSessionStore } from './infrastructure/session-store';
import { readAdminMe } from './infrastructure/admin-reader';
import { createPipelinePorts } from './infrastructure/pipeline-ports';
import type { AdminAuthPorts } from '../../platform/auth/admin';
import type { AdminMe } from '@1minitman/contracts';

export {
  ADMIN_SESSION_ABSOLUTE_MS,
  generateSessionToken,
  hashSessionToken,
} from './domain/session';
export {
  ADMIN_COOKIE_NAME,
  adminCookieName,
  clearedSessionCookie,
  LOCAL_ADMIN_COOKIE_NAME,
  readSessionToken,
  sessionCookie,
} from './infrastructure/session-cookie';
export type {
  AdminSessionStore,
  IssuedSession,
  IssueSessionInput,
} from './infrastructure/session-store';

export interface AdminAccess {
  sessions: AdminSessionStore;
  /** The `session` port of the admin pipeline (`AdminAuthPorts.session`). */
  session: (request: AdminRequest) => Promise<AdminSessionResult>;
  /** Every port of the admin pipeline (MOD-01-API-03). */
  ports: AdminAuthPorts;
  /** `GET /me`. */
  readMe: (adminId: string) => Promise<AdminMe | null>;
}

export interface AdminAccessDeps {
  appEnv: Environment;
  /** The admin pool (`ADMIN_DATABASE_URL`). */
  database: Database;
  now?: () => Date;
}

/**
 * Resolves the session cookie (MOD-01 rule 1, first step): no cookie, a malformed one or an
 * unknown token is `unauthenticated`; a revoked, idle or expired session is `session_expired`.
 * Only the admin cookie is read: a member token is never accepted here (rule 4).
 */
export const createAdminAccess = ({
  appEnv,
  database,
  now = () => new Date(),
}: AdminAccessDeps): AdminAccess => {
  const sessions = createAdminSessionStore(database);
  const session: AdminAccess['session'] = async (request) => {
    const token = readSessionToken(appEnv, request.headers.get('cookie'));
    if (!token || !isWellFormedToken(token)) return { allow: false, code: 'unauthenticated' };
    const found = await sessions.resolve(token, now());
    if (!found) return { allow: false, code: 'unauthenticated' };
    if (found.state !== 'live') return { allow: false, code: 'session_expired' };
    return { allow: true, principal: { adminId: found.adminId, sessionId: found.sessionId } };
  };
  return {
    sessions,
    session,
    ports: { session, ...createPipelinePorts(database, now) },
    readMe: (adminId) => readAdminMe(database, adminId, appEnv, now()),
  };
};

// MOD-01-API-02: the audit writer every module uses for admin writes, reveals and evidence views.
export {
  AuditEntryError,
  AuditMissingError,
  withAuditedAdminTx,
  writeAudit,
} from './infrastructure/audit-writer';
export type { AuditContext, AuditedRow, AuditEntry, AuditFn } from './infrastructure/audit-writer';
export {
  AUDIT_MASKED,
  AUDIT_SECRET,
  auditDiff,
  isSecretField,
  PLAIN_FIELDS,
  revealRecord,
} from './domain/audit-diff';
export type { ShieldOptions } from './domain/audit-diff';
export { auditContextFrom } from './http/audit-context';

// MOD-01-API-03: the pipeline, scopes and GET /me.
export { PASSWORD_CHANGE_ROUTES, createPipelinePorts } from './infrastructure/pipeline-ports';
export { adminScopes, readAdminMe } from './infrastructure/admin-reader';
export { scopeAllows } from './domain/scope';
export type { Scope, ScopeKind, ScopeTarget } from './domain/scope';
export { mountAdminAccessRoutes } from './http/routes';
export type { AdminAccessRoutesDeps } from './http/routes';
