import type { ObjectStorage } from '../../platform/storage';
import {
  createExports,
  createExportScopeChecks,
  type Exports,
  type ExportScopeChecks,
} from './application/exports';
import { createExportsRepository } from './infrastructure/exports-repository';
// Public face of the module: other code imports from here, never from inner folders.
// MOD-01 admin access and governance. MOD-01-API-01: the console-to-API routing of TRX-009 (the
// edge gate lives in platform/auth/admin-edge.ts) and the session cookie, issued and verified.
import type { Environment } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import type { AdminRequest, AdminSessionResult } from '../../platform/auth/admin';
import { isWellFormedToken } from './domain/session';
import { readSessionToken } from './infrastructure/session-cookie';
import { createAdminSessionStore, type AdminSessionStore } from './infrastructure/session-store';
import { adminScopes, readAdminMe } from './infrastructure/admin-reader';
import { createPipelinePorts } from './infrastructure/pipeline-ports';
import { createAdminStreamFilter, type AdminStreamScopeRules } from './application/stream-filter';
import { announcer, type SessionsEnded } from './application/sessions';
import type { AdminStreamFilter } from '../../platform/realtime';
import type { AdminAuthPorts } from '../../platform/auth/admin';
import type { AdminMe } from '@1minitman/contracts';
import type { FieldCipher } from '../../platform/crypto';
import { createOwnAccount } from './application/own-account';
import { createPasskeyEnrolment } from './application/passkey-enrolment';
import { createOwnAccountRepository } from './infrastructure/account-repository';
import type { BreachCheck } from '../../platform/passwords';
import { createSessions } from './application/sessions';
import { createAuditLog, type AuditLog } from './application/audit-log';
import { createAuditLogRepository } from './infrastructure/audit-repository';
import { createSignIn } from './application/sign-in';
import type { PasskeyVerifier, SignInState } from './application/sign-in-ports';
import type { AdminSignInWiring } from './http/routes';
import { createSessionRepository } from './infrastructure/session-repository';
import { createSignInRepository } from './infrastructure/signin-repository';
import { PENDING_SIGNIN_SECONDS } from './infrastructure/signin-state';
import { createApprovalRegistry, type ApprovalRegistry } from './application/approval-registry';
import {
  createApprovalAnnouncer,
  type ApprovalAnnouncerDeps,
} from './infrastructure/approval-announcer';
import { createApprovalEngine, type ApprovalEngine } from './infrastructure/approval-engine';
import { createSecurityAlerts, type AlertRaised } from './application/security-alerts';
import { createAlertsRepository } from './infrastructure/alerts-repository';
import { createAlertMailer } from './infrastructure/alert-mail';
import type { Logger } from '../../platform/logger';
import { registerRbacExecutors } from './infrastructure/rbac-executors';
import { createRbacReader, type RbacReader } from './infrastructure/rbac-reader';
import { registerAdminManagementExecutors } from './infrastructure/admin-management-executors';
import { createAdminDirectory, type AdminDirectory } from './infrastructure/admin-directory';
import {
  createAdminDevices,
  registerDeviceExecutors,
  type AdminDevices,
} from './infrastructure/admin-devices';
import {
  createBreakGlass,
  registerBreakGlassExecutor,
  type BreakGlass,
} from './infrastructure/break-glass';
import { createQueueReassigners, type QueueReassigners } from './application/queue-reassigner';
import type { LiveNumber } from '../../platform/settings';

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
  readMe: (adminId: string, sessionId: string) => Promise<AdminMe | null>;
  /** Sign-in and sign-out (MOD-01-API-04b); present when `signIn` deps were given. */
  signIn?: AdminSignInWiring;
  /** Who receives an admin stream event (MOD-01-API-05c); the composition root gives it to the hub. */
  streamFilter: AdminStreamFilter;
  /** Modules register the executor of each approval-gated action here (MOD-01-API-06). */
  approvalRegistry: ApprovalRegistry;
  /** Requests, decisions and reads of approvals (rules 7, 32–36). */
  approvals: ApprovalEngine;
  /** The reads of roles, permissions and grants (MOD-01-API-07). */
  rbac: RbacReader;
  /** The audit log: search, one row, chain status, export request (MOD-01-API-10). */
  auditLog: AuditLog;
  /** The caller's own exports and their download links (GAP-MOD01-05 (d), TRX-118). */
  exports: Exports;
  /** The admin list and detail, and the unlock without approval (MOD-01-API-08). */
  adminDirectory: AdminDirectory;
  /** Trusted devices: list, registration through approval, revocation (MOD-01-API-09 (b)). */
  adminDevices: AdminDevices;
  /** Break-glass: the account's id and the immediate close (MOD-01-API-09 (c)). */
  breakGlass: BreakGlass;
  /**
   * Where each module that owns a work queue registers its `QueueReassigner` (rule 41,
   * GAP-MOD01-31): a deactivated admin's work goes back through every one of them.
   */
  queueReassigners: QueueReassigners;
  /**
   * P-1043 (TRX-819): where a page whose exports a scoped holder may make registers the check
   * that its export is inside the caller's scopes; without one, only a global grant downloads.
   */
  exportScopes: ExportScopeChecks;
}

export interface AdminAccessDeps {
  appEnv: Environment;
  /** The admin pool (`ADMIN_DATABASE_URL`). */
  database: Database;
  now?: () => Date;
  /**
   * Signs download links in the `exports` bucket; null or absent when the API has no storage
   * settings, and a link then answers `dependency_unavailable`.
   */
  exportsStorage?: Pick<ObjectStorage, 'presignDownload'> | null;
  /** After sessions end, `session.revoked` to the admin's tabs (MOD-01-API-05c); none in tools. */
  sessionsEnded?: SessionsEnded;
  /** After an alert is written, `security.alert` to its recipients (MOD-01-API-09 (a)). */
  alertRaised?: AlertRaised;
  /** Where an alert rule that failed is reported; the sign-in goes on (MOD-01-API-09 (a)). */
  logger?: Pick<Logger, 'warn'>;
  /**
   * Sends an approval event to one admin's tabs (`AdminStreamHub.publishToAdmin`); with it, every
   * committed request and decision also writes the bell rows (TRX-116). None in tools.
   */
  approvalEvents?: ApprovalAnnouncerDeps['publishToAdmin'];
  /**
   * P-1236 (TRX-1010): each module's read rule for its broadcasts (`scope.rule`), so a scoped
   * holder receives what their REST reads show. Absent: global holders only.
   */
  streamScopeRules?: AdminStreamScopeRules;
  /** The `_enc` cipher when no `signIn` deps are given (tests); else `signIn.cipher`. */
  fieldCipher?: FieldCipher;
  /** Pending sign-ins and TOTP step claims (Redis), and the `_enc` column cipher. */
  /** `passkeys` null: no console origin set, passkeys answer 503 (TOTP still works). */
  signIn?: {
    /** P-1003: `admin.pending_signin_seconds` through the live settings; absent, the constant. */
    pendingSeconds?: LiveNumber;
    state: SignInState;
    cipher: FieldCipher;
    passkeys: PasskeyVerifier | null;
    /** The breached-password list (rule 17); a list that cannot be read refuses with 503. */
    breach: BreachCheck;
    /** Tests only: wraps the password check to count calls (rule 8). */
    verifyPassword?: (password: string, hash: string) => Promise<boolean>;
    /**
     * Tests only: the floor every password-step answer waits for (rule 8), 600 ms when left out.
     * Suites that do not test rule 8 pass 0, so each wrong password does not cost a real sleep.
     * The default is kept by `sign-in.test.ts` for its rule-8 tests (the dummy hash, same answer
     * and same time) and its rule-10 lockout test; its other tests pass 0 (P-0249).
     */
    passwordFloorMs?: number;
  };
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
  exportsStorage,
  sessionsEnded,
  alertRaised,
  logger,
  approvalEvents,
  signIn: signInDeps,
  fieldCipher,
  streamScopeRules,
}: AdminAccessDeps): AdminAccess => {
  const sessions = createAdminSessionStore(database);
  const approvalRegistry = createApprovalRegistry();
  // Roles and grants change only through approvals (MOD-01-API-07).
  registerRbacExecutors(approvalRegistry);
  // So do admin accounts (MOD-01-API-08). Without the field cipher (tools), an invite cannot
  // seal its token and refuses with 503 when approved.
  const queueReassigners = createQueueReassigners();
  // P-1043 (TRX-819): filled at start-up by the pages that register an export scope check.
  const exportScopes = createExportScopeChecks();
  const cipher = signInDeps?.cipher ?? fieldCipher ?? noCipher;
  registerAdminManagementExecutors(approvalRegistry, {
    cipher,
    reassigners: queueReassigners,
    ...(sessionsEnded ? { sessionsEnded } : {}),
  });
  // An approved device raises `new_trusted_device` (GAP-MOD01-59): N38 needs the field cipher.
  registerDeviceExecutors(approvalRegistry, {
    mail: createAlertMailer(cipher, logger),
    ...(alertRaised ? { alertRaised } : {}),
  });
  // Opening the break-glass account is an approval too (MOD-01-API-09 (c)).
  registerBreakGlassExecutor(approvalRegistry);
  const session: AdminAccess['session'] = async (request) => {
    const token = readSessionToken(appEnv, request.headers.get('cookie'));
    if (!token || !isWellFormedToken(token)) return { allow: false, code: 'unauthenticated' };
    const found = await sessions.resolve(token, now());
    if (!found) return { allow: false, code: 'unauthenticated' };
    // `cause` tells the console which screen to show: idle lock, absolute end or revoked.
    if (found.state !== 'live') {
      return { allow: false, code: 'session_expired', details: { cause: found.state } };
    }
    return { allow: true, principal: { adminId: found.adminId, sessionId: found.sessionId } };
  };
  const ports = { session, ...createPipelinePorts(database, now) };
  const sessionRepository = createSessionRepository(database);
  const announce = announcer(sessionsEnded);
  const streamFilter = createAdminStreamFilter({
    ports,
    sessionLive: (sessionId) => sessionRepository.sessionLive(sessionId, now()),
    scopesOf: (adminId, permission) => adminScopes(database, adminId, permission),
    ...(streamScopeRules ? { scopeRules: streamScopeRules } : {}),
  });
  // Each alert that names an admin e-mails them N38 (GAP-MOD01-07); no field key, no e-mail.
  const alertMail = createAlertMailer(cipher, logger);
  const repository = createSignInRepository(database, alertRaised, alertMail);
  const securityAlerts =
    signInDeps &&
    createSecurityAlerts({
      repository: createAlertsRepository(database, alertMail),
      state: signInDeps.state,
      ...(alertRaised ? { alertRaised } : {}),
      ...(sessionsEnded ? { sessionsEnded } : {}),
      ...(logger ? { logger } : {}),
      now,
    });
  const approvals = createApprovalEngine({
    database,
    registry: approvalRegistry,
    now,
    ...(approvalEvents
      ? { settled: createApprovalAnnouncer({ database, publishToAdmin: approvalEvents }) }
      : {}),
  });
  const signIn: AdminSignInWiring | undefined = signInDeps && {
    appEnv,
    pendingSeconds: signInDeps.pendingSeconds ?? PENDING_SIGNIN_SECONDS,
    signIn: (limiter) =>
      createSignIn({
        repository,
        state: signInDeps.state,
        cipher: signInDeps.cipher,
        passkeys: signInDeps.passkeys,
        verifyPassword: signInDeps.verifyPassword,
        ...(signInDeps.passwordFloorMs === undefined
          ? {}
          : { passwordFloorMs: signInDeps.passwordFloorMs }),
        limiter,
        now,
        pendingSeconds: signInDeps.pendingSeconds ?? PENDING_SIGNIN_SECONDS,
        alerts: securityAlerts!.signInAlerts,
        // The pipeline's IP step, for an admin who has no session yet.
        ipAllowed: async (ip) =>
          (
            await ports.ip({
              principal: { adminId: '', sessionId: '' },
              permission: '',
              scoped: false,
              request: { method: 'POST', path: '', headers: new Headers(), ip: ip ?? '' },
            })
          ).allow,
        issueSession: ({ adminId, factorId, idleMinutes, caller, verified }) =>
          sessions.issue({
            adminId,
            mfaFactorId: factorId,
            idleMinutes,
            verified,
            ...(caller.ip ? { ip: caller.ip } : {}),
            ...(caller.userAgent ? { userAgent: caller.userAgent } : {}),
            ...(caller.country ? { ipCountry: caller.country } : {}),
            now: now(),
          }),
      }),
    // Another tab of the same browser shares this session: it hears `session.revoked` (rule 20).
    signOut: async ({ caller, adminId, sessionId }) => {
      await repository.signOut({ caller, adminId, sessionId, at: now() });
      await announce(adminId);
    },
    ownAccount: createOwnAccount({
      repository: createOwnAccountRepository(database),
      breach: signInDeps.breach,
      cipher: signInDeps.cipher,
      state: signInDeps.state,
      ...(sessionsEnded ? { sessionsEnded } : {}),
      now,
    }),
    sessions: createSessions({
      repository: sessionRepository,
      signIn: repository,
      state: signInDeps.state,
      cipher: signInDeps.cipher,
      passkeys: signInDeps.passkeys,
      ...(sessionsEnded ? { sessionsEnded } : {}),
      now,
    }),
    securityAlerts: securityAlerts!,
    passkeyEnrolment: createPasskeyEnrolment({
      repository,
      state: signInDeps.state,
      passkeys: signInDeps.passkeys,
      now,
    }),
  };
  return {
    sessions,
    session,
    ports,
    readMe: (adminId, sessionId) =>
      readAdminMe(database, adminId, sessionId, appEnv, Boolean(signInDeps?.passkeys), now()),
    ...(signIn ? { signIn } : {}),
    streamFilter,
    approvalRegistry,
    approvals,
    rbac: createRbacReader(database),
    auditLog: createAuditLog({ repository: createAuditLogRepository(database) }),
    exports: createExports({
      repository: createExportsRepository(database),
      sign: exportsStorage
        ? (key, seconds) =>
            exportsStorage.presignDownload(
              { bucket: 'exports', key },
              { expiresInSeconds: seconds },
            )
        : null,
      // P-1043 (TRX-819): the link checks the caller's scopes for the export's permission.
      scopesOf: (adminId, permission) => adminScopes(database, adminId, permission),
      scopeChecks: exportScopes,
      now,
    }),
    adminDirectory: createAdminDirectory(database, now),
    adminDevices: createAdminDevices({
      database,
      approvals,
      recentlyVerified: (sessionId, at) => repository.recentlyVerified(sessionId, at),
      now,
    }),
    breakGlass: createBreakGlass(database, sessionsEnded ? { sessionsEnded } : {}),
    queueReassigners,
    exportScopes,
  };
};

/** A cipher for wiring without the field key: every use refuses. */
const noCipher: FieldCipher = {
  encrypt: () => Promise.reject(new Error('no field key')),
  decrypt: () => Promise.reject(new Error('no field key')),
};

// MOD-01-API-02: the audit writer every module uses for admin writes, reveals and evidence views.
export {
  AuditEntryError,
  AuditMissingError,
  withAuditedAdminTx,
  writeAudit,
} from './infrastructure/audit-writer';
export type {
  AuditAppended,
  AuditContext,
  AuditedRow,
  AuditEntry,
  AuditFn,
} from './infrastructure/audit-writer';
export { onAuditCommitted } from './infrastructure/audit-writer';
/** The stream event of a committed audit row, and who receives it (GAP-MOD01-05 (e)). */
export const AUDIT_APPENDED_EVENT = 'audit.appended';
export const AUDIT_APPENDED_PERMISSION = 'audit.read';

// MOD-01-API-09 (a): sign-in alerts and the stream events they and the audit log raise.
export { SECURITY_ALERT_EVENT } from './application/security-alerts';
export type { AlertRaised, RaisedAlert } from './application/security-alerts';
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
// MOD-02-API-07: the caller details another module passes to the approval engine.
export { callerFrom } from './http/sign-in-routes';

// MOD-01-API-03: the pipeline, scopes and GET /me.
export { PASSWORD_CHANGE_ROUTES, createPipelinePorts } from './infrastructure/pipeline-ports';
export { adminScopes, readAdminMe } from './infrastructure/admin-reader';
export { scopeAllows } from './domain/scope';
export type { Scope, ScopeKind, ScopeTarget } from './domain/scope';
export { mountAdminAccessRoutes } from './http/routes';
export type { AuditLog } from './application/audit-log';
// P-0529: other modules' exports file `admin_exports` rows and answer with the same item.
export type { QueuedExportRow } from './application/audit-log';
export { EXPORT_COLUMNS } from './infrastructure/exports-repository';
export { exportItem } from './http/export-routes';
export { createPasskeyVerifier } from './infrastructure/passkey-verifier';
export { inviteTokenDigest, newInviteToken } from './application/sign-in';
// MOD-01-API-09 (d): the first admins, for the bootstrap CLI (TRX-134).
export { activateIfReady } from './infrastructure/signin-repository';
export {
  BOOTSTRAP_ROLE,
  BootstrapRefused,
  bootstrapAdmins,
  type BootstrapInput,
  type BootstrapInvite,
  type BootstrapPerson,
  type BootstrapRefusal,
} from './infrastructure/bootstrap';
export {
  DISPLAY_NAME,
  FULL_NAME,
  normaliseEmail,
} from './infrastructure/admin-management-executors';
export { INVITE_ENROLMENT_ROUTES } from './infrastructure/pipeline-ports';
export type { AdminAccessRoutesDeps, AdminSignInWiring } from './http/routes';

// MOD-01-API-04: credential primitives (04a) and sign-in (04b).
export { createSignIn, PASSWORD_STEP_FLOOR_MS, TOTP_SECRET_COLUMN } from './application/sign-in';
export type { SignIn } from './application/sign-in';
export {
  createMemorySignInState,
  createRedisSignInState,
  PENDING_SIGNIN_SECONDS,
  SIGNIN_SETTINGS,
} from './infrastructure/signin-state';
export { FACTOR_ENROLMENT_ROUTES } from './infrastructure/pipeline-ports';
export { SESSION_REVOKED_EVENT, createAdminStreamFilter } from './application/stream-filter';
export type { AdminStreamScopeRule, AdminStreamScopeRules } from './application/stream-filter';
export type { SessionsEnded } from './application/sessions';

// MOD-01-API-06: the approval engine and the executor registry.
export {
  ApprovalRegistryError,
  createApprovalRegistry,
  sameFields,
} from './application/approval-registry';
export type {
  ApprovalAuditFn,
  ApprovalExecution,
  ApprovalExecutor,
  ApprovalFields,
  ApprovalPayload,
  ApprovalRegistry,
} from './application/approval-registry';
export {
  APPROVAL_EXPIRY_KEY,
  createApprovalEngine,
  type ApprovalRequestInput,
} from './infrastructure/approval-engine';
export {
  APPROVAL_CREATED_EVENT,
  APPROVAL_DECIDED_EVENT,
  APPROVAL_REQUESTED_NOTIFICATION,
  approvalTitle,
} from './infrastructure/approval-announcer';
export type {
  ApprovalActor,
  ApprovalEngine,
  ApprovalRow,
  ApprovalStatus,
} from './infrastructure/approval-engine';
export { approvalAccepted } from './http/approval-routes';

// MOD-01-API-08: admin user management and the QueueReassigner port.
export { createQueueReassigners, QueueReassignerError } from './application/queue-reassigner';
// P-1043 (TRX-819): the per-page export scope checks.
export type { ExportScopeCheck, ExportScopeChecks } from './application/exports';
export type {
  QueueReassigner,
  QueueReassigners,
  QueueReassignment,
} from './application/queue-reassigner';
export type { AdminDirectory } from './infrastructure/admin-directory';
export type { AdminDevices } from './infrastructure/admin-devices';
