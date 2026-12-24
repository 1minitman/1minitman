import type { AdminMe } from '@1minitman/contracts';
import { adminMeRoute, adminStreamRoute } from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { IdempotencyStore } from '../../../platform/idempotency';
import type { RateLimits } from '../../../platform/rate-limit';
import type { AdminStreamHub } from '../../../platform/realtime';
import type { AuditLog } from '../application/audit-log';
import type { Exports } from '../application/exports';
import { mountExportRoutes } from './export-routes';
import type { OwnAccount } from '../application/own-account';
import { mountAuditRoutes } from './audit-routes';
import type { Sessions } from '../application/sessions';
import { mountOwnAccountRoutes } from './own-account-routes';
import { mountSessionRoutes } from './session-routes';
import type { SecurityAlerts } from '../application/security-alerts';
import { mountAlertRoutes } from './alert-routes';
import { mountApprovalRoutes } from './approval-routes';
import { mountRbacRoutes } from './rbac-routes';
import { mountAdminManagementRoutes } from './admin-management-routes';
import { mountAdminDeviceRoutes } from './admin-device-routes';
import type { AdminDirectory } from '../infrastructure/admin-directory';
import type { AdminDevices } from '../infrastructure/admin-devices';
import type { BreakGlass } from '../infrastructure/break-glass';
import { mountBreakGlassRoutes } from './break-glass-routes';
import type { RbacReader } from '../infrastructure/rbac-reader';
import type { ApprovalEngine } from '../infrastructure/approval-engine';
import { mountSignInRoutes, type SignInRoutesDeps } from './sign-in-routes';

/** Sign-in as wired by the composition root; absent in tools and tests that do not sign in. */
export type AdminSignInWiring = Omit<SignInRoutesDeps, 'guards' | 'rateLimits' | 'idempotency'> & {
  ownAccount: OwnAccount;
  sessions: Sessions;
  /** Sign-in alerts and the answer to them (MOD-01-API-09 (a)). */
  securityAlerts: SecurityAlerts;
};

/** One refusal for every unwired step. */
const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));

/** Without wiring, every sign-in step refuses (the document still lists the operations). */
const unwired: AdminSignInWiring = {
  appEnv: 'local',
  pendingSeconds: 0,
  signIn: () => ({
    password: down,
    totp: down,
    recoveryCode: down,
    passkeyOptions: down,
    passkey: down,
    acceptInvite: down,
  }),
  signOut: down,
  ownAccount: {
    setPassword: down,
    startTotp: down,
    confirmTotp: down,
    removeFactor: down,
    regenerateRecoveryCodes: down,
  },
  passkeyEnrolment: {
    options: down,
    verify: down,
  },
  securityAlerts: {
    signInAlerts: { afterFailure: down, afterSignIn: down },
    drain: down,
    list: down,
    access: down,
    respond: down,
  },
  sessions: {
    stepUpOptions: down,
    stepUp: down,
    keepAlive: down,
    ownSessions: down,
    revokeOwn: down,
    revokeOwnOthers: down,
    listSessions: down,
    listLoginAttempts: down,
    revokeAny: down,
    revokeAll: down,
  },
};

/** Without an engine, every approval route refuses (the document still lists them). */
const unwiredApprovals: ApprovalEngine = {
  requestInTx: down,
  request: down,
  approve: down,
  reject: down,
  cancel: down,
  list: down,
  count: down,
  get: down,
};

const unwiredDirectory: AdminDirectory = {
  list: down,
  detail: down,
  unlock: down,
  byEmail: down,
  isSuperAdmin: down,
};

const unwiredDevices: AdminDevices = { list: down, register: down, revoke: down };
const unwiredBreakGlass: BreakGlass = { accountId: down, close: down };

const unwiredRbac: RbacReader = {
  permissions: down,
  roles: down,
  role: down,
  matrix: down,
  grants: down,
  roleHistory: down,
  effectivePermissions: down,
};

/** Without a database every audit read refuses (the document still lists the operations). */
const unwiredAuditLog: AuditLog = {
  list: down,
  entry: down,
  chainStatus: down,
  requestExport: down,
  requestChainRun: down,
  requestMatrixExport: down,
};

const unwiredExports: Exports = {
  list: down,
  get: down,
  permissionOf: down,
  downloadLink: down,
};

/** What the routes need from the module (`SurfaceDeps.adminAccess`). */
export interface AdminAccessRoutesDeps {
  guards: AdminGuards;
  readMe: (adminId: string, sessionId: string) => Promise<AdminMe | null>;
  rateLimits: RateLimits;
  /** `Idempotency-Key` replays for admin writes (TRX-012). */
  idempotency: IdempotencyStore;
  /** The SSE response for one tab: `realtime.adminStream.stream` (MOD-01-API-05c). */
  stream: AdminStreamHub['stream'];
  signIn?: AdminSignInWiring;
  /** The approval engine (MOD-01-API-06); without it the approval routes answer 503. */
  approvals?: ApprovalEngine;
  /** The reads of roles and grants (MOD-01-API-07); without it they answer 503. */
  rbac?: RbacReader;
  /** The audit log (MOD-01-API-10); absent in tools and tests that do not read it. */
  auditLog?: AuditLog;
  /** The caller's own exports and their links (GAP-MOD01-05 (d)); absent as `auditLog` is. */
  exports?: Exports;
  /** Admin accounts (MOD-01-API-08); without it the reads and the unlock answer 503. */
  adminDirectory?: AdminDirectory;
  /** Trusted devices (MOD-01-API-09 (b)); without it every device route answers 503. */
  adminDevices?: AdminDevices;
  /** Break-glass (MOD-01-API-09 (c)); without it both routes answer 503. */
  breakGlass?: BreakGlass;
}

/** MOD-01 routes on the admin surface router (base path `/admin/v1`). */
export const mountAdminAccessRoutes = (router: Router, deps: AdminAccessRoutesDeps): Router => {
  router.use(adminMeRoute.path, deps.guards.requireAdminSession());
  router.openapi(adminMeRoute, async (c) => {
    const admin = currentAdmin(c);
    const me = await deps.readMe(admin.adminId, admin.sessionId);
    if (!me) throw new ProblemError('unauthenticated');
    return c.json(me, 200);
  });
  // A revoked, idle or expired session cannot open a stream; one open when its session ends
  // receives `session.revoked` (MOD-01-API-05c).
  router.use(adminStreamRoute.path, deps.guards.requireAdminSession());
  router.openapi(adminStreamRoute, (c) => deps.stream(c, currentAdmin(c)) as never);
  const wiring = deps.signIn ?? unwired;
  mountSignInRoutes(router, {
    ...wiring,
    guards: deps.guards,
    rateLimits: deps.rateLimits,
    idempotency: deps.idempotency,
  });
  mountOwnAccountRoutes(router, {
    guards: deps.guards,
    ownAccount: wiring.ownAccount,
    idempotency: deps.idempotency,
  });
  mountSessionRoutes(router, {
    appEnv: wiring.appEnv,
    guards: deps.guards,
    rateLimits: deps.rateLimits,
    sessions: wiring.sessions,
    idempotency: deps.idempotency,
  });
  mountAlertRoutes(router, {
    appEnv: wiring.appEnv,
    guards: deps.guards,
    alerts: wiring.securityAlerts,
    idempotency: deps.idempotency,
  });
  mountApprovalRoutes(router, {
    guards: deps.guards,
    approvals: deps.approvals ?? unwiredApprovals,
    idempotency: deps.idempotency,
  });
  mountRbacRoutes(router, {
    guards: deps.guards,
    rbac: deps.rbac ?? unwiredRbac,
    approvals: deps.approvals ?? unwiredApprovals,
    idempotency: deps.idempotency,
  });
  mountAdminManagementRoutes(router, {
    guards: deps.guards,
    directory: deps.adminDirectory ?? unwiredDirectory,
    approvals: deps.approvals ?? unwiredApprovals,
    idempotency: deps.idempotency,
  });
  mountAdminDeviceRoutes(router, {
    guards: deps.guards,
    devices: deps.adminDevices ?? unwiredDevices,
    idempotency: deps.idempotency,
  });
  mountBreakGlassRoutes(router, {
    appEnv: wiring.appEnv,
    guards: deps.guards,
    breakGlass: deps.breakGlass ?? unwiredBreakGlass,
    approvals: deps.approvals ?? unwiredApprovals,
    idempotency: deps.idempotency,
  });
  mountAuditRoutes(router, {
    guards: deps.guards,
    auditLog: deps.auditLog ?? unwiredAuditLog,
    idempotency: deps.idempotency,
  });
  mountExportRoutes(router, {
    guards: deps.guards,
    exports: deps.exports ?? unwiredExports,
    idempotency: deps.idempotency,
  });
  return router;
};
