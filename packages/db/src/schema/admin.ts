import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, cidr, citext, inet, isoCountry, sha256Hash, TIMESTAMPTZ } from './types';

// Admin access and governance (MOD-01; schema section 3, [TR §7]). Constraints, indexes, foreign
// keys, triggers and the audit hash chain are owned by the SQL migrations; models carry only what
// queries need: names, types, nullability, defaults. Value lists below mirror the CHECKs and enums
// of migration 0001 (and 0009 for `password_change_required`).

/** `admin_status_t` [SQL]. */
export const ADMIN_STATUSES = ['invited', 'active', 'suspended', 'deactivated'] as const;
export const adminStatus = pgEnum('admin_status_t', ADMIN_STATUSES);
export type AdminStatus = (typeof ADMIN_STATUSES)[number];

/** `mfa_kind_t` [SQL]. */
export const MFA_KINDS = ['totp', 'webauthn'] as const;
export const mfaKind = pgEnum('mfa_kind_t', MFA_KINDS);
export type MfaKind = (typeof MFA_KINDS)[number];

/** `scope_kind_t` [SQL]: the reach of a grant. */
export const SCOPE_KINDS = ['global', 'country', 'city', 'queue', 'own'] as const;
export const scopeKind = pgEnum('scope_kind_t', SCOPE_KINDS);
export type ScopeKind = (typeof SCOPE_KINDS)[number];

/** `approval_status_t` [SQL] (`failed` per TRX-029). */
export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'executed',
  'cancelled',
  'failed',
] as const;
export const approvalStatus = pgEnum('approval_status_t', APPROVAL_STATUSES);
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** `actor_kind_t` [SQL]: who wrote an audit row. */
export const ACTOR_KINDS = ['system', 'member', 'admin'] as const;
export const actorKind = pgEnum('actor_kind_t', ACTOR_KINDS);
export type ActorKind = (typeof ACTOR_KINDS)[number];

/** `admin_login_attempts.step` CHECK. */
export const ADMIN_LOGIN_STEPS = ['password', 'mfa', 'invite'] as const;
export type AdminLoginStep = (typeof ADMIN_LOGIN_STEPS)[number];

/**
 * `admin_security_alerts.rule` CHECK: the seven anomaly rules of [ADM A03], and a newly approved
 * trusted device (migration 0041, GAP-MOD01-59).
 */
export const ADMIN_ALERT_RULES = [
  'new_network',
  'new_country',
  'impossible_travel',
  'repeated_failures',
  'spray',
  'offhours_super_admin',
  'passkey_anomaly',
  'new_trusted_device',
] as const;
export type AdminAlertRule = (typeof ADMIN_ALERT_RULES)[number];

/** `admin_security_alerts.status` CHECK: how an alert was answered. */
export const ADMIN_ALERT_STATUSES = ['open', 'expected', 'not_me', 'network_blocked'] as const;
export type AdminAlertStatus = (typeof ADMIN_ALERT_STATUSES)[number];

/** `admin_exports.status` and `format` CHECKs. */
export const ADMIN_EXPORT_STATUSES = ['queued', 'building', 'ready', 'expired', 'failed'] as const;
export type AdminExportStatus = (typeof ADMIN_EXPORT_STATUSES)[number];
export const ADMIN_EXPORT_FORMATS = ['csv', 'jsonl', 'xlsx', 'pdf', 'zip'] as const;
export type AdminExportFormat = (typeof ADMIN_EXPORT_FORMATS)[number];

/** `admin_audit_chain_runs.result` CHECK. */
export const AUDIT_CHAIN_RESULTS = ['ok', 'broken', 'failed'] as const;
export type AuditChainResult = (typeof AUDIT_CHAIN_RESULTS)[number];

/** `security_incidents.status` CHECK (incidents are managed in MOD-17; MOD-01 opens them). */
export const SECURITY_INCIDENT_STATUSES = ['open', 'contained', 'resolved', 'post_mortem'] as const;
export type SecurityIncidentStatus = (typeof SECURITY_INCIDENT_STATUSES)[number];

const uuidV7 = sql`uuid_v7()`;

/** Staff accounts. `mfa_required` is always true (CHECK). */
export const adminUsers = pgTable('admin_users', {
  id: uuid().primaryKey().default(uuidV7),
  email: citext().notNull(),
  fullName: text('full_name').notNull(),
  displayName: text('display_name').notNull(),
  passwordHash: text('password_hash'),
  status: adminStatus().notNull().default('invited'),
  mfaRequired: boolean('mfa_required').notNull().default(true),
  invitedBy: uuid('invited_by'),
  inviteTokenHash: sha256Hash('invite_token_hash'),
  inviteExpiresAt: timestamp('invite_expires_at', TIMESTAMPTZ),
  lastLoginAt: timestamp('last_login_at', TIMESTAMPTZ),
  passwordSetAt: timestamp('password_set_at', TIMESTAMPTZ),
  failedLogins: smallint('failed_logins').notNull().default(0),
  lockedUntil: timestamp('locked_until', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  deactivatedAt: timestamp('deactivated_at', TIMESTAMPTZ),
  lockedAt: timestamp('locked_at', TIMESTAMPTZ),
  lockedBy: uuid('locked_by'),
  lockReason: text('lock_reason'),
  lockIncidentId: uuid('lock_incident_id'),
  isBreakGlass: boolean('is_break_glass').notNull().default(false),
  passwordChangeRequired: boolean('password_change_required').notNull().default(false),
});

/** TOTP (secret encrypted with a field key) or WebAuthn factors. */
export const adminMfaFactors = pgTable('admin_mfa_factors', {
  id: uuid().primaryKey().default(uuidV7),
  adminId: uuid('admin_id').notNull(),
  kind: mfaKind().notNull(),
  label: text().notNull(),
  totpSecretEnc: bytea('totp_secret_enc'),
  webauthnCredentialId: bytea('webauthn_credential_id'),
  webauthnPublicKey: bytea('webauthn_public_key'),
  webauthnSignCount: bigint('webauthn_sign_count', { mode: 'number' }),
  webauthnTransports: text('webauthn_transports').array(),
  aaguid: uuid(),
  confirmedAt: timestamp('confirmed_at', TIMESTAMPTZ),
  lastUsedAt: timestamp('last_used_at', TIMESTAMPTZ),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * Single-use recovery codes, digests only. Written and consumed only through
 * `admin_issue_recovery_codes()` and `admin_consume_recovery_code()`; the member API login has
 * no access to this table.
 */
export const adminRecoveryCodes = pgTable('admin_recovery_codes', {
  id: uuid().primaryKey().default(uuidV7),
  adminId: uuid('admin_id').notNull(),
  codeHash: sha256Hash('code_hash').notNull(),
  batchId: uuid('batch_id').notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  usedAt: timestamp('used_at', TIMESTAMPTZ),
  usedIp: inet('used_ip'),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
});

/** Cookie sessions; `expires_at` is at most created + 8 h (CHECK). */
export const adminSessions = pgTable('admin_sessions', {
  id: uuid().primaryKey().default(uuidV7),
  adminId: uuid('admin_id').notNull(),
  tokenHash: sha256Hash('token_hash').notNull(),
  mfaFactorId: uuid('mfa_factor_id'),
  mfaVerifiedAt: timestamp('mfa_verified_at', TIMESTAMPTZ).notNull(),
  reauthAt: timestamp('reauth_at', TIMESTAMPTZ),
  ip: inet(),
  userAgent: text('user_agent'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', TIMESTAMPTZ).notNull().defaultNow(),
  idleExpiresAt: timestamp('idle_expires_at', TIMESTAMPTZ).notNull(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
  revokeReason: text('revoke_reason'),
  ipCountry: isoCountry('ip_country'),
  ipCity: text('ip_city'),
  asn: integer(),
});

/** Every sign-in step, successful or not. */
export const adminLoginAttempts = pgTable('admin_login_attempts', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  emailHash: sha256Hash('email_hash').notNull(),
  adminId: uuid('admin_id'),
  ip: inet(),
  userAgent: text('user_agent'),
  step: text().$type<AdminLoginStep>().notNull(),
  success: boolean().notNull(),
  failureReason: text('failure_reason'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  ipCountry: isoCountry('ip_country'),
  ipCity: text('ip_city'),
  asn: integer(),
});

/** Device allow-list; `approved_by` is never the admin (CHECK). */
export const adminTrustedDevices = pgTable('admin_trusted_devices', {
  id: uuid().primaryKey().default(uuidV7),
  adminId: uuid('admin_id').notNull(),
  label: text().notNull(),
  platform: text().notNull(),
  mfaFactorId: uuid('mfa_factor_id'),
  deviceCertFingerprint: sha256Hash('device_cert_fingerprint'),
  registeredAt: timestamp('registered_at', TIMESTAMPTZ).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', TIMESTAMPTZ),
  approvedBy: uuid('approved_by'),
  approvalId: uuid('approval_id'),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
  revokedBy: uuid('revoked_by'),
  registeredIp: inet('registered_ip'),
  rejectedAt: timestamp('rejected_at', TIMESTAMPTZ),
  rejectReason: text('reject_reason'),
  incidentId: uuid('incident_id'),
});

/** Anomaly alerts on staff accounts and networks. */
export const adminSecurityAlerts = pgTable('admin_security_alerts', {
  id: uuid().primaryKey().default(uuidV7),
  rule: text().$type<AdminAlertRule>().notNull(),
  adminId: uuid('admin_id'),
  ip: inet(),
  ipPrefix: cidr('ip_prefix'),
  country: isoCountry(),
  city: text(),
  evidence: jsonb().notNull().default({}),
  status: text().$type<AdminAlertStatus>().notNull().default('open'),
  respondedBy: uuid('responded_by'),
  respondedAt: timestamp('responded_at', TIMESTAMPTZ),
  incidentId: uuid('incident_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** The permission catalogue (89 seeded keys, and `audit.verify_chain` from migration 0040). */
export const adminPermissions = pgTable('admin_permissions', {
  key: text().primaryKey(),
  domain: text().notNull(),
  description: text().notNull(),
  isSensitive: boolean('is_sensitive').notNull().default(false),
  requiresReason: boolean('requires_reason').notNull().default(true),
  requiresApproval: boolean('requires_approval').notNull().default(false),
  requiresReauth: boolean('requires_reauth').notNull().default(false),
  allowedScopes: scopeKind('allowed_scopes').array().notNull().default(sql`'{global}'`),
  dependsOn: text('depends_on').array().notNull().default(sql`'{}'`),
});

/** Roles (10 system roles); `super_admin` has `max_holders = 2`. */
export const adminRoles = pgTable('admin_roles', {
  id: uuid().primaryKey().default(uuidV7),
  key: text().notNull(),
  name: text().notNull(),
  description: text().notNull(),
  isSystem: boolean('is_system').notNull().default(false),
  maxHolders: smallint('max_holders'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  archivedAt: timestamp('archived_at', TIMESTAMPTZ),
});

/** The permissions of each role. */
export const adminRolePermissions = pgTable('admin_role_permissions', {
  roleId: uuid('role_id').notNull(),
  permissionKey: text('permission_key').notNull(),
  grantedBy: uuid('granted_by'),
  grantedAt: timestamp('granted_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Grants of a role to an admin, with scope; break-glass grants last at most 4 h (CHECK). */
export const adminUserRoles = pgTable('admin_user_roles', {
  id: uuid().primaryKey().default(uuidV7),
  adminId: uuid('admin_id').notNull(),
  roleId: uuid('role_id').notNull(),
  scopeKind: scopeKind('scope_kind').notNull().default('global'),
  scopeValue: text('scope_value'),
  grantedBy: uuid('granted_by'),
  grantedAt: timestamp('granted_at', TIMESTAMPTZ).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
  revokedBy: uuid('revoked_by'),
  isBreakGlass: boolean('is_break_glass').notNull().default(false),
});

/** Four-eyes requests; `decided_by` is never `requested_by` (CHECK). */
export const adminApprovals = pgTable('admin_approvals', {
  id: uuid().primaryKey().default(uuidV7),
  permissionKey: text('permission_key').notNull(),
  action: text().notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  payload: jsonb().notNull().default({}),
  reason: text().notNull(),
  requestedBy: uuid('requested_by').notNull(),
  requestedAt: timestamp('requested_at', TIMESTAMPTZ).notNull().defaultNow(),
  status: approvalStatus().notNull().default('pending'),
  decidedBy: uuid('decided_by'),
  decidedAt: timestamp('decided_at', TIMESTAMPTZ),
  decisionNote: text('decision_note'),
  executedAt: timestamp('executed_at', TIMESTAMPTZ),
  executionError: text('execution_error'),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ)
    .notNull()
    .default(sql`(now() + '72:00:00'::interval)`),
  approverId: uuid('approver_id'),
});

/**
 * The audit log (partitioned monthly by `created_at`). Insert only: the chain columns
 * (`chain_seq`, `prev_hash`, `row_hash`) are filled by the `trg_audit_chain` trigger, and UPDATE
 * and DELETE are refused by `trg_audit_immutable`. Write it through the audit writer of
 * `MOD-01-API-02`, never directly.
 */
export const adminAuditLog = pgTable('admin_audit_log', {
  id: bigint({ mode: 'number' }).notNull().default(sql`nextval('admin_audit_log_id_seq'::regclass)`),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  actorKind: actorKind('actor_kind').notNull().default('admin'),
  adminId: uuid('admin_id'),
  sessionId: uuid('session_id'),
  permissionKey: text('permission_key'),
  action: text().notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  reason: text(),
  approvalId: uuid('approval_id'),
  before: jsonb(),
  after: jsonb(),
  ip: inet(),
  userAgent: text('user_agent'),
  requestId: text('request_id'),
  prevHash: bytea('prev_hash'),
  rowHash: bytea('row_hash'),
  chainSeq: bigint('chain_seq', { mode: 'number' }),
});

/** One row per audit chain verification; manual runs cover at most 7 days (CHECK). */
export const adminAuditChainRuns = pgTable('admin_audit_chain_runs', {
  id: uuid().primaryKey().default(uuidV7),
  startedAt: timestamp('started_at', TIMESTAMPTZ).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', TIMESTAMPTZ),
  rangeFrom: timestamp('range_from', TIMESTAMPTZ).notNull(),
  rangeTo: timestamp('range_to', TIMESTAMPTZ).notNull(),
  rowsChecked: bigint('rows_checked', { mode: 'number' }),
  result: text().$type<AuditChainResult>(),
  firstBadChainSeq: bigint('first_bad_chain_seq', { mode: 'number' }),
  firstBadCreatedAt: timestamp('first_bad_created_at', TIMESTAMPTZ),
  runBy: uuid('run_by'),
  incidentId: uuid('incident_id'),
  /** TRX-119: the highest chain_seq this run checked; null before its first row. */
  lastChainSeq: bigint('last_chain_seq', { mode: 'number' }),
  /** TRX-119: `chain_mismatch` or `null_chain_seq`; set exactly when the result is broken. */
  breakCause: text('break_cause').$type<'chain_mismatch' | 'null_chain_seq'>(),
  /** TRX-119: rows with no `chain_seq` when the run started. */
  nullChainSeqRows: bigint('null_chain_seq_rows', { mode: 'number' }),
});

/** Console exports; the file lives 24 h, the row 7 years. */
export const adminExports = pgTable('admin_exports', {
  id: uuid().primaryKey().default(uuidV7),
  requestedBy: uuid('requested_by').notNull(),
  permissionKey: text('permission_key').notNull(),
  approvalId: uuid('approval_id'),
  module: text().notNull(),
  kind: text().notNull(),
  filters: jsonb().notNull().default({}),
  format: text().$type<AdminExportFormat>().notNull(),
  status: text().$type<AdminExportStatus>().notNull().default('queued'),
  rowCount: bigint('row_count', { mode: 'number' }),
  bytes: bigint({ mode: 'number' }),
  storageKey: text('storage_key'),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ),
  downloadedAt: timestamp('downloaded_at', TIMESTAMPTZ),
  downloadCount: smallint('download_count').notNull().default(0),
  error: text(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  /** When `exports.admin.build` claimed the row: a 30-minute lease (migration 0011, TRX-118). */
  claimedAt: timestamp('claimed_at', TIMESTAMPTZ),
});

/** The console bell (written here, shown by `MOD-00-ADM-03`). */
export const adminNotifications = pgTable('admin_notifications', {
  id: uuid().primaryKey().default(uuidV7),
  adminId: uuid('admin_id').notNull(),
  type: text().notNull(),
  priority: smallint().notNull().default(2),
  title: text().notNull(),
  body: text(),
  link: text(),
  dedupeKey: text('dedupe_key'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  readAt: timestamp('read_at', TIMESTAMPTZ),
});

/**
 * Security incidents: opened by MOD-01 ("This wasn't me", a broken chain, a break-glass close),
 * managed in MOD-17. `public_ref` comes from a sequence default: SI-nnnn, at least four digits and
 * never cut (SI-0042, SI-10000; migration 0188, GAP-MOD01-33).
 */
export const securityIncidents = pgTable('security_incidents', {
  id: uuid().primaryKey().default(uuidV7),
  title: text().notNull(),
  severity: smallint().notNull(),
  category: text().notNull(),
  status: text().$type<SecurityIncidentStatus>().notNull().default('open'),
  ownerAdminId: uuid('owner_admin_id'),
  awareAt: timestamp('aware_at', TIMESTAMPTZ).notNull().defaultNow(),
  regulatorNotifiedAt: timestamp('regulator_notified_at', TIMESTAMPTZ),
  containedAt: timestamp('contained_at', TIMESTAMPTZ),
  resolvedAt: timestamp('resolved_at', TIMESTAMPTZ),
  memberImpactCount: integer('member_impact_count'),
  summary: text(),
  postMortemUrl: text('post_mortem_url'),
  links: jsonb().notNull().default([]),
  timeline: jsonb().notNull().default([]),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  publicRef: text('public_ref')
    .notNull()
    .default(sql`security_incident_ref(nextval('security_incident_ref_seq'::regclass))`),
  regulatorReference: text('regulator_reference'),
  regulatorNotice: text('regulator_notice'),
});
