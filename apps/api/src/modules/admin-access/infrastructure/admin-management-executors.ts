import { enqueueNotification, type Tx } from '@1minitman/db';
import { adminUsers } from '@1minitman/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import type { FieldCipher } from '../../../platform/crypto';
import type {
  ApprovalCheckRefusal,
  ApprovalExecutor,
  ApprovalRegistry,
} from '../application/approval-registry';
import type { QueueReassigners } from '../application/queue-reassigner';
import type { SessionsEnded } from '../application/sessions';
import { newInviteToken } from '../application/sign-in';
import { inviteGrantProblem, parseGrant, SUPER_ADMIN_ROLE, type NewGrant } from './rbac-executors';

// Admin user management as approval-gated changes (MOD-01-API-08, rules 41–45 and 48; [ADM A08];
// TRX-120). Every write of A08 but a plain unlock needs `admins.manage` (reason, approval,
// re-auth): the route stores a request and these executors make the change when a second admin
// approves. An unlock needs `admins.unlock`, and an approval only while a security incident linked
// to the lock is open (rule 44, OD-29); its executor serves that case.
//
// Targets and touched fields (the A05 pattern, TRX-115):
// - invite: no target and `{}` for a new e-mail; `admin_user/<id>` and its `status` for the
//   re-invite of a deactivated admin (GAP-MOD01-10 (c)).
// - resend, suspend, reactivate, deactivate, reset MFA, unlock: `admin_user/<id>`; its `status`
//   (and the lock fields for unlock).
// - update: `admin_user/<id>`; the names the change sets.
//
// Nobody acts on their own account here (rule 42, `barred`); the console's own-account page does
// that. The last active super admin is never suspended or deactivated (rule 42, `check`).

export const MANAGE_PERMISSION = 'admins.manage';
export const UNLOCK_PERMISSION = 'admins.unlock';
/** `admin.invite_valid_hours`: how long an invite link works (baseline key, migration 0009 bounds). */
export const INVITE_VALID_HOURS_KEY = 'admin.invite_valid_hours';
/** `admin.allowed_email_domains`: the staff domains (AD-01, rule 45). */
export const ALLOWED_DOMAINS_KEY = 'admin.allowed_email_domains';
/** The staff invitation template (migration 0009, DEC-008). */
export const INVITE_TEMPLATE = 'N37';
/** Cipher columns of the N37 outbox row, both bound to the admin's id (`recipient_ref_id`). */
export const INVITE_RECIPIENT_COLUMN = 'notifications.recipient_enc';
export const INVITE_TOKEN_COLUMN = 'notifications.params.token_enc';
/** Staff have no locale column; the console and its e-mails are English (TRX-120). */
export const STAFF_LOCALE = 'en';

export const FULL_NAME = { min: 2, max: 120 } as const;
export const DISPLAY_NAME = { min: 2, max: 40 } as const;
export const EMAIL_MAX = 254;
const EMAIL = /^[^@\s]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/;

const field = (path: string, code: string, message: string): ApprovalCheckRefusal => ({
  code: 'validation',
  details: { errors: [{ path, code, message }] },
});
const illegal = (detail: string, extra: Record<string, unknown> = {}): ApprovalCheckRefusal => ({
  code: 'illegal_state',
  details: { detail, ...extra },
});

const isText = (value: unknown, bounds: { min: number; max: number }): value is string =>
  typeof value === 'string' &&
  value.trim() === value &&
  value.length >= bounds.min &&
  value.length <= bounds.max;

/** The address as stored and compared: trimmed, lower case; null when not an address. */
export const normaliseEmail = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= EMAIL_MAX && EMAIL.test(email) ? email : null;
};

export const emailDigest = (email: string) =>
  new Uint8Array(createHash('sha256').update(email, 'utf8').digest());

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

type AdminRow = {
  id: string;
  email: string;
  status: 'invited' | 'active' | 'suspended' | 'deactivated';
  full_name: string;
  display_name: string;
  invite_expires_at: Date | string | null;
  locked_until: Date | string | null;
  lock_incident_id: string | null;
  is_break_glass: boolean;
};

/** The admin row, locked with NO KEY UPDATE when asked: the lock of rule 34 for A08 changes. */
const adminOf = async (tx: Tx, adminId: string | null, lock = false): Promise<AdminRow | null> => {
  if (!adminId) return null;
  const rows = await tx.execute<AdminRow>(sql`
    SELECT id, email::text AS email, status::text AS status, full_name, display_name,
           invite_expires_at, locked_until, lock_incident_id, is_break_glass
    FROM admin_users WHERE id = ${adminId}::uuid
    ${lock ? sql`FOR NO KEY UPDATE` : sql``}`);
  return rows[0] ?? null;
};

/**
 * An active admin with a live global `super_admin` grant. Break-glass grants count here: they
 * make a super admin for their 4 hours (rule 43's approver).
 */
export const isActiveSuperAdmin = async (tx: Tx, adminId: string): Promise<boolean> => {
  const rows = await tx.execute(sql`
    SELECT 1 FROM admin_users u
    JOIN admin_user_roles g ON g.admin_id = u.id
    JOIN admin_roles r ON r.id = g.role_id
    WHERE u.id = ${adminId}::uuid AND u.status = 'active' AND r.key = ${SUPER_ADMIN_ROLE}
      AND g.scope_kind = 'global' AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR g.expires_at > now())
    LIMIT 1`);
  return rows.length > 0;
};

/**
 * Rule 42: the last active super admin stays. Counted without break-glass grants, which end on
 * their own within 4 hours. The role row is locked, so two approvals that each remove one of the
 * last two super admins are serialised and the second is refused.
 */
const lastSuperAdminProblem = async (
  tx: Tx,
  adminId: string,
): Promise<ApprovalCheckRefusal | null> => {
  const holders = await tx.execute<{ admin_id: string }>(sql`
    WITH role AS (
      SELECT id FROM admin_roles WHERE key = ${SUPER_ADMIN_ROLE} FOR UPDATE
    )
    SELECT DISTINCT g.admin_id::text AS admin_id
    FROM admin_user_roles g
    JOIN role ON role.id = g.role_id
    JOIN admin_users u ON u.id = g.admin_id
    WHERE u.status = 'active' AND g.scope_kind = 'global' AND g.revoked_at IS NULL
      AND NOT g.is_break_glass AND (g.expires_at IS NULL OR g.expires_at > now())`);
  const ids = holders.map((row) => row.admin_id);
  if (!ids.includes(adminId)) return null;
  if (ids.length > 1) return null;
  return illegal('the last active super admin cannot be suspended or deactivated', {
    cause: 'last_super_admin',
  });
};

/** A whole-number config value within the key's own bounds; null when missing or invalid. */
const configInt = async (tx: Tx, key: string): Promise<number | null> => {
  const [row] = await tx.execute<{
    value: unknown;
    min_value: string | null;
    max_value: string | null;
  }>(sql`SELECT value, min_value, max_value FROM remote_config WHERE key = ${key}`);
  if (!row) return null;
  const value = Number(row.value);
  if (!Number.isInteger(value) || value <= 0) return null;
  if (row.min_value !== null && value < Number(row.min_value)) return null;
  if (row.max_value !== null && value > Number(row.max_value)) return null;
  return value;
};

/** The staff domains, lower case; null when the key is missing or not a list of domains. */
export const allowedDomains = async (tx: Tx): Promise<string[] | null> => {
  const [row] = await tx.execute<{ value: unknown }>(
    sql`SELECT value FROM remote_config WHERE key = ${ALLOWED_DOMAINS_KEY}`,
  );
  const value = typeof row?.value === 'string' ? safeJson(row.value) : row?.value;
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((domain) => typeof domain === 'string' && /^[a-z0-9.-]+$/i.test(domain))) {
    return null;
  }
  return (value as string[]).map((domain) => domain.toLowerCase());
};

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

/**
 * Rule 45: the address's domain equals one of `admin.allowed_email_domains` exactly (no
 * subdomains). A missing or malformed key refuses with 503: there is no fallback (rule 3).
 */
const staffDomainProblem = async (tx: Tx, email: string): Promise<ApprovalCheckRefusal | null> => {
  const domains = await allowedDomains(tx);
  if (!domains) return { code: 'dependency_unavailable' };
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return domains.includes(domain)
    ? null
    : field('email', 'not_allowed', 'the address is not on a staff domain');
};

/** The display name N37 names as the inviter: the admin who asked for the invite or resend. */
const inviterNameOf = async (tx: Tx, adminId: string): Promise<string> => {
  const [row] = await tx
    .select({ name: adminUsers.displayName })
    .from(adminUsers)
    .where(eq(adminUsers.id, adminId));
  if (!row) throw new Error(`requesting admin ${adminId} not found`);
  return row.name;
};

/** `admin.invite_valid_hours`, or a 503 problem. */
const inviteHours = async (tx: Tx): Promise<number> => {
  const hours = await configInt(tx, INVITE_VALID_HOURS_KEY);
  if (hours === null) throw new ProblemError('dependency_unavailable');
  return hours;
};

/** Revokes every live session of the admin, with the reason; the ids ended. */
const endSessions = async (tx: Tx, adminId: string, reason: string): Promise<number> => {
  const ended = await tx.execute(sql`
    UPDATE admin_sessions SET revoked_at = now(), revoke_reason = ${reason}
    WHERE admin_id = ${adminId}::uuid AND revoked_at IS NULL
    RETURNING id`);
  return ended.length;
};

/** Factors, the recovery codes still unused, and the trusted devices of those factors. */
const revokeFactors = async (tx: Tx, adminId: string, by: string) => {
  const factors = await tx.execute(sql`
    UPDATE admin_mfa_factors SET revoked_at = now()
    WHERE admin_id = ${adminId}::uuid AND revoked_at IS NULL RETURNING id`);
  const codes = await tx.execute(sql`
    UPDATE admin_recovery_codes SET revoked_at = now()
    WHERE admin_id = ${adminId}::uuid AND revoked_at IS NULL AND used_at IS NULL RETURNING id`);
  const devices = await tx.execute(sql`
    UPDATE admin_trusted_devices SET revoked_at = now(), revoked_by = ${by}::uuid
    WHERE admin_id = ${adminId}::uuid AND revoked_at IS NULL AND mfa_factor_id IS NOT NULL
    RETURNING id`);
  return { factors: factors.length, codes: codes.length, devices: devices.length };
};

/**
 * Queues N37 with the token sealed (rule 48, GAP-MOD01-14): the address in `recipient_enc` and
 * the token in `params.token_enc`, both sealed for the admin's id (`recipient_ref_id`), which
 * `notifications.deliver` opens to build the link and clears once the e-mail is sent. No role
 * details (rule 45). One row per approval: a retried execution writes none twice. The copy's
 * other arguments (TRX-176: `name`, `hours`) travel in plain `params`: the inviter's display name
 * and `admin.invite_valid_hours` (P-0307; without them the e-mail failed to render).
 */
const queueInvite = async (
  tx: Tx,
  cipher: FieldCipher,
  input: {
    adminId: string;
    email: string;
    token: string;
    expiresAt: Date;
    approvalId: string;
    inviterName: string;
    hours: number;
  },
) => {
  const encoder = new TextEncoder();
  let addressEncrypted: Uint8Array;
  let tokenSealed: Uint8Array;
  try {
    addressEncrypted = await cipher.encrypt(
      INVITE_RECIPIENT_COLUMN,
      input.adminId,
      encoder.encode(input.email),
    );
    tokenSealed = await cipher.encrypt(
      INVITE_TOKEN_COLUMN,
      input.adminId,
      encoder.encode(input.token),
    );
  } catch {
    // No field key: the invite cannot be sent, so it is not made (the request can be retried).
    throw new ProblemError('dependency_unavailable');
  }
  await enqueueNotification(tx, {
    templateCode: INVITE_TEMPLATE,
    recipient: {
      kind: 'admin',
      channel: 'email',
      addressEncrypted,
      addressHash: emailDigest(input.email),
      sourceId: input.adminId,
    },
    locale: STAFF_LOCALE,
    params: {
      token_enc: Buffer.from(tokenSealed).toString('base64'),
      invite_expires_at: input.expiresAt.toISOString(),
      name: input.inviterName,
      hours: String(input.hours),
    },
    dedupeKey: `admin_invite:${input.approvalId}`,
  });
};

/**
 * Mints the token, stores its hash and expiry, and queues the e-mail (N37). With no cipher the
 * e-mail is not queued: the break-glass account's invite goes only to its custodians, printed
 * by the bootstrap (TRX-134). The token, for the bootstrap to print, and the expiry.
 */
export const issueInvite = async (
  tx: Tx,
  cipher: FieldCipher | null,
  input: { adminId: string; email: string; approvalId: string; inviterName: string },
): Promise<{ token: string; expiresAt: Date }> => {
  const hours = await inviteHours(tx);
  const { token, tokenHash } = newInviteToken();
  const [row] = await tx
    .update(adminUsers)
    .set({
      inviteTokenHash: tokenHash,
      inviteExpiresAt: sql`now() + make_interval(hours => ${hours}::int)`,
    })
    .where(eq(adminUsers.id, input.adminId))
    .returning({ expiresAt: adminUsers.inviteExpiresAt });
  const expiresAt = row?.expiresAt as Date;
  if (cipher) await queueInvite(tx, cipher, { ...input, token, expiresAt, hours });
  return { token, expiresAt };
};

const plainGrant = (grant: NewGrant) => ({
  role_id: grant.role_id,
  scope_kind: grant.scope_kind,
  scope_value: grant.scope_value,
  expires_at: grant.expires_at,
});

// Invite.

export type Invite = {
  email: string;
  full_name: string;
  display_name: string;
  roles: NewGrant[];
};

const parseInvite = (change: unknown): Invite | null => {
  const value = change as Partial<Record<keyof Invite, unknown>> | null;
  if (!value) return null;
  const email = normaliseEmail(value.email);
  if (!email || email !== value.email) return null;
  if (!isText(value.full_name, FULL_NAME) || !isText(value.display_name, DISPLAY_NAME)) {
    return null;
  }
  if (!Array.isArray(value.roles) || value.roles.length === 0) return null;
  const roles: NewGrant[] = [];
  const seen = new Set<string>();
  for (const item of value.roles) {
    const grant = parseGrant(item);
    if (!grant) return null;
    const key = `${grant.role_id}|${grant.scope_kind}|${grant.scope_value ?? ''}`;
    if (seen.has(key)) return null;
    seen.add(key);
    roles.push(grant);
  }
  return { email, full_name: value.full_name, display_name: value.display_name, roles };
};

/** The admin that has this address, whatever its status. */
export const adminByEmail = async (
  tx: Tx,
  email: string,
): Promise<{ id: string; status: AdminRow['status'] } | null> => {
  const rows = await tx.execute<{ id: string; status: AdminRow['status'] }>(sql`
    SELECT id, status::text AS status FROM admin_users WHERE email = ${email}::citext`);
  return rows[0] ?? null;
};

/**
 * The break-glass account opens and closes only through break-glass (MOD-01-API-09 (c),
 * TRX-123): a plain reactivation would skip the second super admin's approval and the 4-hour
 * grant, and a plain suspension would skip the close's incident and grant revocation. A
 * deactivation would leave no account for rule 24, and a re-invite would make it an ordinary
 * admin with grants that never end.
 */
const breakGlassProblem = (admin: AdminRow): ApprovalCheckRefusal | null =>
  admin.is_break_glass
    ? illegal('the break-glass account opens and closes through break-glass', {
        cause: 'break_glass',
      })
    : null;

const inviteExecutor = (cipher: FieldCipher): ApprovalExecutor<Invite> => ({
  action: 'admin.invite',
  permissionKey: MANAGE_PERMISSION,
  targetType: 'admin_user',
  parse: parseInvite,
  async current(tx, targetId) {
    if (targetId === null) return {};
    const admin = await adminOf(tx, targetId, true);
    return admin ? { status: admin.status } : null;
  },
  async check(tx, targetId, change) {
    // Never a re-invite of the break-glass account, whatever else is wrong (TRX-123).
    const target = targetId === null ? null : await adminOf(tx, targetId);
    const breakGlass = target && breakGlassProblem(target);
    if (breakGlass) return breakGlass;
    const domain = await staffDomainProblem(tx, change.email);
    if (domain) return domain;
    if ((await configInt(tx, INVITE_VALID_HOURS_KEY)) === null) {
      return { code: 'dependency_unavailable' };
    }
    const holder = await adminByEmail(tx, change.email);
    if (targetId === null) {
      if (holder) return { code: 'duplicate', details: { detail: 'an admin has this address' } };
    } else {
      // A re-invite: the same row, still deactivated, still this address (GAP-MOD01-10 (c)).
      if (!holder || holder.id !== targetId) return { code: 'not_found' };
      if (holder.status !== 'deactivated') return illegal(`the admin is ${holder.status}`);
    }
    for (const grant of change.roles) {
      const problem = await inviteGrantProblem(tx, targetId, grant);
      if (problem) return problem;
    }
    return null;
  },
  // Only a super admin asks for a re-invite ([ADM A08], OD-31 / AD-01): the route checks the
  // requester, since `barred` would bind the approver too, and any eligible admin may approve.
  barred: (_tx, adminId, targetId) => Promise.resolve(targetId !== null && adminId === targetId),
  // The invitee's address is shown only to admins who manage admins (TRX-120).
  maskFor: (reader) => (reader.has(MANAGE_PERMISSION) ? [] : ['email']),
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    let adminId: string;
    if (targetId === null) {
      try {
        const [row] = await tx
          .insert(adminUsers)
          .values({
            email: change.email,
            fullName: change.full_name,
            displayName: change.display_name,
            status: 'invited',
            invitedBy: requestedBy,
          })
          .returning({ id: adminUsers.id });
        adminId = row!.id;
      } catch (error) {
        // The address was taken between the request and now (check ran in this transaction,
        // so only a concurrent insert gets here).
        if ((error as { code?: string }).code === '23505') {
          throw new ProblemError('duplicate', { detail: 'an admin has this address' });
        }
        throw error;
      }
    } else {
      adminId = targetId;
      await tx
        .update(adminUsers)
        .set({
          status: 'invited',
          fullName: change.full_name,
          displayName: change.display_name,
          invitedBy: requestedBy,
          passwordHash: null,
          passwordSetAt: null,
          passwordChangeRequired: false,
          deactivatedAt: null,
          failedLogins: 0,
          lockedUntil: null,
          lockedAt: null,
          lockedBy: null,
          lockReason: null,
          lockIncidentId: null,
        })
        .where(and(eq(adminUsers.id, targetId), eq(adminUsers.status, 'deactivated')));
    }
    for (const grant of change.roles) {
      await tx.execute(sql`
        INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, scope_value, granted_by, expires_at)
        VALUES (${adminId}::uuid, ${grant.role_id}::uuid, ${grant.scope_kind}::scope_kind_t,
                ${grant.scope_value}, ${requestedBy}::uuid, ${grant.expires_at}::timestamptz)`);
    }
    const { expiresAt } = await issueInvite(tx, cipher, {
      adminId,
      email: change.email,
      approvalId,
      inviterName: await inviterNameOf(tx, requestedBy),
    });
    return {
      before: targetId === null ? null : { status: 'deactivated' },
      after: {
        id: adminId,
        status: 'invited',
        invite_expires_at: expiresAt.toISOString(),
        reinvite: targetId !== null,
        roles: change.roles.map(plainGrant),
      },
      plain: ['id', 'status', 'invite_expires_at', 'reinvite', 'roles'],
      createdId: adminId,
    };
  },
});

// Resend.

const resendExecutor = (cipher: FieldCipher): ApprovalExecutor<Record<string, never>> => ({
  action: 'admin.invite.resend',
  permissionKey: MANAGE_PERMISSION,
  targetType: 'admin_user',
  parse: (change) => (change && typeof change === 'object' ? {} : null),
  async current(tx, targetId) {
    const admin = await adminOf(tx, targetId, true);
    return admin ? { status: admin.status, invite_expires_at: iso(admin.invite_expires_at) } : null;
  },
  async check(tx, targetId) {
    const admin = await adminOf(tx, targetId);
    if (!admin) return { code: 'not_found' };
    if (admin.status !== 'invited') return illegal(`the admin is ${admin.status}`);
    if ((await configInt(tx, INVITE_VALID_HOURS_KEY)) === null) {
      return { code: 'dependency_unavailable' };
    }
    return null;
  },
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  async execute(tx, { approvalId, targetId, requestedBy }) {
    const admin = await adminOf(tx, targetId, true);
    if (!admin) throw new Error(`admin ${targetId} vanished under its lock`);
    // The old link stops working: its hash is replaced.
    const { expiresAt } = await issueInvite(tx, cipher, {
      adminId: admin.id,
      email: admin.email,
      approvalId,
      inviterName: await inviterNameOf(tx, requestedBy),
    });
    return {
      before: { invite_expires_at: iso(admin.invite_expires_at) },
      after: { invite_expires_at: expiresAt.toISOString(), token_rotated: true },
      plain: ['invite_expires_at', 'token_rotated'],
    };
  },
});

// Update (names).

type NameChange = { full_name?: string; display_name?: string };

const updateExecutor: ApprovalExecutor<NameChange> = {
  action: 'admin.update',
  permissionKey: MANAGE_PERMISSION,
  targetType: 'admin_user',
  parse(change) {
    const value = change as Record<string, unknown> | null;
    if (!value || typeof value !== 'object') return null;
    const keys = Object.keys(value);
    if (keys.length === 0 || keys.some((key) => key !== 'full_name' && key !== 'display_name')) {
      return null;
    }
    const result: NameChange = {};
    if ('full_name' in value) {
      if (!isText(value.full_name, FULL_NAME)) return null;
      result.full_name = value.full_name;
    }
    if ('display_name' in value) {
      if (!isText(value.display_name, DISPLAY_NAME)) return null;
      result.display_name = value.display_name;
    }
    return result;
  },
  async current(tx, targetId, change) {
    const admin = await adminOf(tx, targetId, true);
    if (!admin) return null;
    return Object.fromEntries(
      Object.keys(change).map((key) => [key, admin[key as keyof NameChange]]),
    );
  },
  async check(tx, targetId) {
    const admin = await adminOf(tx, targetId);
    if (!admin) return { code: 'not_found' };
    if (admin.status === 'deactivated') return illegal('the admin is deactivated');
    return null;
  },
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  async execute(tx, { targetId, change }) {
    const admin = await adminOf(tx, targetId, true);
    await tx
      .update(adminUsers)
      .set({
        ...(change.full_name !== undefined ? { fullName: change.full_name } : {}),
        ...(change.display_name !== undefined ? { displayName: change.display_name } : {}),
      })
      .where(eq(adminUsers.id, targetId ?? ''));
    return {
      before: admin
        ? Object.fromEntries(
            Object.keys(change).map((key) => [key, admin[key as keyof NameChange]]),
          )
        : null,
      after: change,
      // Staff names are shown to every admin who may read admins (TRX-120).
      plain: ['full_name', 'display_name'],
    };
  },
};

// Suspend, reactivate, deactivate.

const statusField = async (tx: Tx, targetId: string | null) => {
  const admin = await adminOf(tx, targetId, true);
  return admin ? { status: admin.status } : null;
};

const suspendExecutor = (announce: (adminId: string) => Promise<void>): ApprovalExecutor => ({
  action: 'admin.suspend',
  permissionKey: MANAGE_PERMISSION,
  targetType: 'admin_user',
  parse: (change) => (change && typeof change === 'object' ? {} : null),
  current: (tx, targetId) => statusField(tx, targetId),
  async check(tx, targetId) {
    const admin = await adminOf(tx, targetId);
    if (!admin) return { code: 'not_found' };
    if (admin.status !== 'active') return illegal(`the admin is ${admin.status}`);
    return breakGlassProblem(admin) ?? lastSuperAdminProblem(tx, admin.id);
  },
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  async execute(tx, { targetId }) {
    const adminId = targetId ?? '';
    await tx.update(adminUsers).set({ status: 'suspended' }).where(eq(adminUsers.id, adminId));
    // Grants are kept but inert: the pipeline refuses an admin who is not active (rule 49).
    const sessions = await endSessions(tx, adminId, 'suspended');
    return {
      before: { status: 'active' },
      after: { status: 'suspended', sessions_ended: sessions },
      plain: ['status', 'sessions_ended'],
      afterCommit: () => announce(adminId),
    };
  },
});

const reactivateExecutor: ApprovalExecutor = {
  action: 'admin.reactivate',
  permissionKey: MANAGE_PERMISSION,
  targetType: 'admin_user',
  parse: (change) => (change && typeof change === 'object' ? {} : null),
  current: (tx, targetId) => statusField(tx, targetId),
  async check(tx, targetId) {
    const admin = await adminOf(tx, targetId);
    if (!admin) return { code: 'not_found' };
    // Only from suspended: a deactivated admin comes back only through a re-invite.
    if (admin.status !== 'suspended') return illegal(`the admin is ${admin.status}`);
    return breakGlassProblem(admin);
  },
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  async execute(tx, { targetId }) {
    await tx
      .update(adminUsers)
      .set({ status: 'active' })
      .where(eq(adminUsers.id, targetId ?? ''));
    return {
      before: { status: 'suspended' },
      after: { status: 'active' },
      plain: ['status'],
    };
  },
};

type Deactivation = { reassign_to: string | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const deactivateExecutor = (
  reassigners: QueueReassigners,
  announce: (adminId: string) => Promise<void>,
): ApprovalExecutor<Deactivation> => ({
  action: 'admin.deactivate',
  permissionKey: MANAGE_PERMISSION,
  targetType: 'admin_user',
  parse(change) {
    const value = change as { reassign_to?: unknown } | null;
    if (!value || typeof value !== 'object') return null;
    const to = value.reassign_to ?? null;
    if (to !== null && (typeof to !== 'string' || !UUID.test(to))) return null;
    return { reassign_to: to === null ? null : to.toLowerCase() };
  },
  current: (tx, targetId) => statusField(tx, targetId),
  async check(tx, targetId, change) {
    const admin = await adminOf(tx, targetId);
    if (!admin) return { code: 'not_found' };
    if (admin.status === 'deactivated') return illegal('the admin is deactivated');
    const breakGlass = breakGlassProblem(admin);
    if (breakGlass) return breakGlass;
    if (change.reassign_to !== null) {
      const to = await adminOf(tx, change.reassign_to);
      if (!to || to.status !== 'active' || to.id === admin.id) {
        return field('reassign_to', 'not_allowed', 'work goes to another active admin');
      }
    }
    return lastSuperAdminProblem(tx, admin.id);
  },
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  async execute(tx, { approvalId, targetId, change, requestedBy, audit }) {
    const admin = await adminOf(tx, targetId, true);
    if (!admin) throw new Error(`admin ${targetId} vanished under its lock`);
    const adminId = admin.id;
    await tx
      .update(adminUsers)
      .set({
        status: 'deactivated',
        deactivatedAt: sql`now()`,
        inviteTokenHash: null,
        inviteExpiresAt: null,
      })
      .where(eq(adminUsers.id, adminId));
    const sessions = await endSessions(tx, adminId, 'deactivated');
    const grants = await tx.execute(sql`
      UPDATE admin_user_roles SET revoked_at = now(), revoked_by = ${requestedBy}::uuid
      WHERE admin_id = ${adminId}::uuid AND revoked_at IS NULL RETURNING id`);
    const revoked = await revokeFactors(tx, adminId, requestedBy);
    // A leaver's devices go too, not only those tied to a factor.
    const devices = await tx.execute(sql`
      UPDATE admin_trusted_devices SET revoked_at = now(), revoked_by = ${requestedBy}::uuid
      WHERE admin_id = ${adminId}::uuid AND revoked_at IS NULL RETURNING id`);
    // Rule 41: their work goes back to its queues, through every registered reassigner.
    const moved = await reassigners.reassignAll(tx, {
      adminId,
      reassignTo: change.reassign_to,
      approvalId,
    });
    for (const { kind, count } of moved) {
      await audit({
        action: 'admin.queue.reassign',
        targetType: 'admin_user',
        targetId: adminId,
        approvalId,
        after: { kind, count, reassign_to: change.reassign_to },
        plain: ['kind', 'count', 'reassign_to'],
      });
    }
    // Their own pending requests are cancelled, so none runs after they have gone (TRX-120).
    const cancelled = await tx.execute<{ id: string }>(sql`
      UPDATE admin_approvals SET status = 'cancelled', decision_note = 'requester_deactivated'
      WHERE requested_by = ${adminId}::uuid AND status = 'pending'
      RETURNING id::text AS id`);
    for (const { id } of cancelled) {
      await audit({
        action: 'approval.cancel',
        targetType: 'admin_approval',
        targetId: id,
        approvalId: id,
        before: { status: 'pending' },
        after: { status: 'cancelled', cause: 'requester_deactivated' },
        plain: ['status', 'cause'],
      });
    }
    // Others' requests that name the leaver as their approver go back to any eligible approver
    // (rule 41): only the named approver may decide them, and the leaver can no longer sign in.
    const released = await tx.execute<{ id: string }>(sql`
      UPDATE admin_approvals SET approver_id = NULL
      WHERE approver_id = ${adminId}::uuid AND status = 'pending'
      RETURNING id::text AS id`);
    for (const { id } of released) {
      await audit({
        action: 'approval.reassign',
        targetType: 'admin_approval',
        targetId: id,
        approvalId: id,
        before: { approver_id: adminId },
        after: { approver_id: null, cause: 'approver_deactivated' },
        plain: ['approver_id', 'cause'],
      });
    }
    return {
      before: { status: admin.status },
      after: {
        status: 'deactivated',
        sessions_ended: sessions,
        grants_revoked: grants.length,
        factors_revoked: revoked.factors,
        recovery_codes_revoked: revoked.codes,
        devices_revoked: revoked.devices + devices.length,
        requests_cancelled: cancelled.length,
        approvals_released: released.length,
        reassign_to: change.reassign_to,
      },
      plain: [
        'status',
        'sessions_ended',
        'grants_revoked',
        'factors_revoked',
        'recovery_codes_revoked',
        'devices_revoked',
        'requests_cancelled',
        'approvals_released',
        'reassign_to',
      ],
      afterCommit: () => announce(adminId),
    };
  },
});

// Reset MFA.

const resetMfaExecutor = (announce: (adminId: string) => Promise<void>): ApprovalExecutor => ({
  action: 'admin.mfa.reset',
  permissionKey: MANAGE_PERMISSION,
  targetType: 'admin_user',
  parse: (change) => (change && typeof change === 'object' ? {} : null),
  current: (tx, targetId) => statusField(tx, targetId),
  async check(tx, targetId) {
    const admin = await adminOf(tx, targetId);
    if (!admin) return { code: 'not_found' };
    if (admin.status !== 'active' && admin.status !== 'suspended') {
      return illegal(`the admin is ${admin.status}`);
    }
    return null;
  },
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  // Rule 43: approved only by a super admin; rule 32 keeps the requester out.
  mayDecide: (tx, adminId) => isActiveSuperAdmin(tx, adminId),
  async execute(tx, { targetId, requestedBy }) {
    const adminId = targetId ?? '';
    const revoked = await revokeFactors(tx, adminId, requestedBy);
    const sessions = await endSessions(tx, adminId, 'mfa_reset');
    // With no factor, the next sign-in after the password goes to enrolment; the password is
    // changed too (TRX-102).
    await tx
      .update(adminUsers)
      .set({ passwordChangeRequired: true })
      .where(eq(adminUsers.id, adminId));
    return {
      before: null,
      after: {
        factors_revoked: revoked.factors,
        recovery_codes_revoked: revoked.codes,
        devices_revoked: revoked.devices,
        sessions_ended: sessions,
        password_change_required: true,
      },
      plain: [
        'factors_revoked',
        'recovery_codes_revoked',
        'devices_revoked',
        'sessions_ended',
        'password_change_required',
      ],
      afterCommit: () => announce(adminId),
    };
  },
});

// Unlock.

/**
 * Rule 44: an incident is open until it is resolved (`resolved`, `post_mortem`; TRX-120). One
 * definition with the incidents register (MOD-17 rule 15, P-0656): the contracts' set.
 */
export { OPEN_INCIDENT_STATUSES } from '@1minitman/contracts';
import { OPEN_INCIDENT_STATUSES } from '@1minitman/contracts';

export const isLocked = (admin: { locked_until: Date | string | null }, at: Date) =>
  admin.locked_until !== null && new Date(admin.locked_until) > at;

/** True when the lock names a security incident that is still open. */
export const lockIncidentOpen = async (tx: Tx, incidentId: string | null): Promise<boolean> => {
  if (!incidentId) return false;
  const rows = await tx.execute(sql`
    SELECT 1 FROM security_incidents
    WHERE id = ${incidentId}::uuid
      AND status IN (${sql.join(
        OPEN_INCIDENT_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})`);
  return rows.length > 0;
};

/** Clears the lock; the fields before, for the audit row. */
export const clearLock = async (tx: Tx, adminId: string) => {
  const [before] = await tx.execute<{
    locked_until: Date | null;
    failed_logins: number;
    lock_reason: string | null;
    lock_incident_id: string | null;
  }>(sql`
    SELECT locked_until, failed_logins, lock_reason, lock_incident_id::text AS lock_incident_id
    FROM admin_users WHERE id = ${adminId}::uuid`);
  await tx
    .update(adminUsers)
    .set({
      lockedUntil: null,
      failedLogins: 0,
      lockedAt: null,
      lockedBy: null,
      lockReason: null,
      lockIncidentId: null,
    })
    .where(eq(adminUsers.id, adminId));
  return {
    before: before
      ? {
          locked_until: iso(before.locked_until),
          failed_logins: before.failed_logins,
          lock_reason: before.lock_reason,
          lock_incident_id: before.lock_incident_id,
        }
      : null,
    after: { locked_until: null, failed_logins: 0, lock_reason: null, lock_incident_id: null },
    plain: ['locked_until', 'failed_logins', 'lock_reason', 'lock_incident_id'] as const,
  };
};

const unlockExecutor: ApprovalExecutor = {
  action: 'admin.unlock',
  permissionKey: UNLOCK_PERMISSION,
  targetType: 'admin_user',
  parse: (change) => (change && typeof change === 'object' ? {} : null),
  async current(tx, targetId) {
    const admin = await adminOf(tx, targetId, true);
    return admin
      ? { locked_until: iso(admin.locked_until), lock_incident_id: admin.lock_incident_id }
      : null;
  },
  async check(tx, targetId) {
    const admin = await adminOf(tx, targetId);
    if (!admin) return { code: 'not_found' };
    if (!isLocked(admin, new Date())) return illegal('the admin is not locked');
    return null;
  },
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  async execute(tx, { targetId }) {
    const cleared = await clearLock(tx, targetId ?? '');
    return { ...cleared, plain: [...cleared.plain] };
  },
};

export interface AdminManagementExecutorDeps {
  /** Seals the invite address and token (rule 48). */
  cipher: FieldCipher;
  reassigners: QueueReassigners;
  sessionsEnded?: SessionsEnded;
}

/** Registers the A08 executors; the composition root calls it once at start-up. */
export const registerAdminManagementExecutors = (
  registry: ApprovalRegistry,
  deps: AdminManagementExecutorDeps,
): void => {
  const announce = async (adminId: string) => {
    await deps.sessionsEnded?.(adminId).catch(() => undefined);
  };
  registry.register(inviteExecutor(deps.cipher));
  registry.register(resendExecutor(deps.cipher));
  registry.register(updateExecutor);
  registry.register(suspendExecutor(announce));
  registry.register(reactivateExecutor);
  registry.register(deactivateExecutor(deps.reassigners, announce));
  registry.register(resetMfaExecutor(announce));
  registry.register(unlockExecutor);
};
