import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// Break-glass (MOD-01-API-09 (c), rule 24, [ADM A03g], TRX-123): opening and closing the single
// dormant `is_break_glass` account. Shared by the API (the approval executor and
// `POST /break-glass/close`), the worker (`admin.break_glass.expire`) and the offline CLI
// (`apps/api/src/cli/break-glass.ts`), so a close is the same whoever makes it. Every function
// runs in the caller's transaction; the caller writes the audit rows through `audit`.

/** `ck_bg_expiry`: a break-glass grant lasts at most 4 hours (baseline A10). */
export const BREAK_GLASS_HOURS = 4;
export const BREAK_GLASS_ROLE = 'super_admin';
/** `admin_notifications.type` of the two events (point 18; no seed: the column is free text). */
export const BREAK_GLASS_ACTIVATED = 'breakglass.activated';
export const BREAK_GLASS_CLOSED = 'breakglass.closed';
/** Where the bell sends a super admin: the account's page in the console. */
export const breakGlassLink = (adminId: string) => `/access/admins/${adminId}`;

/** The incident a close opens for review (point 15). */
export const BREAK_GLASS_INCIDENT = {
  title: 'Break-glass access closed: review its actions',
  severity: 2,
  category: 'admin_access_abuse',
} as const;

/** One audit row a close writes; the caller's writer adds the actor. */
export interface BreakGlassAuditEntry {
  action: string;
  targetType: string;
  targetId?: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  /** Fields that hold no personal data, written as they are. */
  plain?: readonly string[];
}
export type BreakGlassAudit = (entry: BreakGlassAuditEntry) => Promise<unknown>;

/** A state that refuses the step; nothing was written. */
export type BreakGlassRefusal = 'no_account' | 'not_suspended' | 'live_grant' | 'not_open';

export class BreakGlassRefused extends Error {
  constructor(readonly refusal: BreakGlassRefusal) {
    super(`break-glass refused: ${refusal}`);
    this.name = 'BreakGlassRefused';
  }
}

export type BreakGlassAccount = {
  id: string;
  status: 'invited' | 'active' | 'suspended' | 'deactivated';
};

/** The single `is_break_glass` row (`uq_one_break_glass`), locked when asked; null when none. */
export const breakGlassAccount = async (
  tx: Tx,
  lock = false,
): Promise<BreakGlassAccount | null> => {
  const rows = await tx.execute<BreakGlassAccount>(sql`
    SELECT id::text AS id, status::text AS status FROM admin_users WHERE is_break_glass
    ${lock ? sql`FOR NO KEY UPDATE` : sql``}`);
  return rows[0] ?? null;
};

/** The account's break-glass grant not yet revoked (live, or expired and not yet closed). */
export const openBreakGlassGrant = async (
  tx: Tx,
  adminId: string,
): Promise<{ id: string; granted_at: string; expires_at: string } | null> => {
  const rows = await tx.execute<{ id: string; granted_at: string; expires_at: string }>(sql`
    SELECT id::text AS id,
           to_char(granted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS granted_at,
           to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at
    FROM admin_user_roles
    WHERE admin_id = ${adminId}::uuid AND is_break_glass AND revoked_at IS NULL
    ORDER BY granted_at DESC LIMIT 1
    FOR UPDATE`);
  return rows[0] ?? null;
};

/** A SQL template tag: Drizzle's `sql` or postgres.js's `sql`. */
export type SqlTag<T> = (strings: TemplateStringsArray, ...values: string[]) => T;

/**
 * Who is told when the super admins are (point 18; GAP-MOD02-39), as one SQL template that both
 * drivers run with their own tag, so the API and the worker ask the same question: Drizzle's
 * `sql` through `superAdminRecipients` (the API and the break-glass flow), postgres.js's `sql` as
 * a fragment in the worker's `notifySuperAdmins`. Every active admin with a live global
 * `super_admin` grant: a time-bound grant counts until it expires; a revoked or expired grant, a
 * scoped grant, a break-glass grant and the break-glass account never do. One row per admin, in id
 * order. "The CTO" has no address yet (GAP-MOD01-37).
 */
export const superAdminRecipientsSql = <T>(tag: SqlTag<T>): T => tag`
    SELECT DISTINCT g.admin_id::text AS admin_id
      FROM admin_user_roles g
      JOIN admin_roles r ON r.id = g.role_id AND r.key = ${BREAK_GLASS_ROLE}
      JOIN admin_users u ON u.id = g.admin_id
     WHERE u.status = 'active' AND NOT u.is_break_glass AND g.scope_kind = 'global'
       AND NOT g.is_break_glass AND g.revoked_at IS NULL
       AND (g.expires_at IS NULL OR g.expires_at > now())
     ORDER BY 1`;

/**
 * The ids `superAdminRecipientsSql` names, in the caller's transaction, as one statement: the
 * config news wrapper (MOD-02, GAP-MOD02-39) and its tests rely on that.
 */
export const superAdminRecipients = async (tx: Tx): Promise<string[]> => {
  const rows = await tx.execute<{ admin_id: string }>(superAdminRecipientsSql(sql));
  return rows.map((row) => row.admin_id);
};

const notify = async (
  tx: Tx,
  recipients: string[],
  input: { type: string; accountId: string; grantId: string },
) => {
  for (const adminId of recipients) {
    // The title is the type, an identifier; the console words it by type.
    await tx.execute(sql`
      INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
      VALUES (${adminId}::uuid, ${input.type}, 1, ${input.type},
              ${breakGlassLink(input.accountId)}, ${`${input.type}:${input.grantId}`})
      ON CONFLICT DO NOTHING`);
  }
};

export interface BreakGlassOpened {
  adminId: string;
  grantId: string;
  expiresAt: string;
  notified: string[];
  /** The account's row before and after, for the caller's `breakglass.activate` audit row. */
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  plain: readonly string[];
}

/**
 * Opens the account: active, the old lock cleared, and a global `super_admin` grant with
 * `is_break_glass` for 4 hours; every super admin is told. Refuses when there is no account, it
 * is not suspended (not yet sealed, or already open) or a grant is still open.
 */
export const openBreakGlass = async (
  tx: Tx,
  input: { grantedBy: string | null },
): Promise<BreakGlassOpened> => {
  const account = await breakGlassAccount(tx, true);
  if (!account) throw new BreakGlassRefused('no_account');
  if (await openBreakGlassGrant(tx, account.id)) throw new BreakGlassRefused('live_grant');
  if (account.status !== 'suspended') throw new BreakGlassRefused('not_suspended');
  await tx.execute(sql`
    UPDATE admin_users SET status = 'active', locked_until = NULL, locked_at = NULL,
      locked_by = NULL, lock_reason = NULL, lock_incident_id = NULL, failed_logins = 0
    WHERE id = ${account.id}::uuid`);
  const [grant] = await tx.execute<{ id: string; expires_at: string }>(sql`
    INSERT INTO admin_user_roles
      (admin_id, role_id, scope_kind, granted_by, granted_at, expires_at, is_break_glass)
    SELECT ${account.id}::uuid, r.id, 'global', ${input.grantedBy}::uuid, now(),
           now() + make_interval(hours => ${BREAK_GLASS_HOURS}), true
    FROM admin_roles r WHERE r.key = ${BREAK_GLASS_ROLE}
    RETURNING id::text AS id,
      to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at`);
  if (!grant) throw new Error(`the ${BREAK_GLASS_ROLE} role is missing`);
  const notified = await superAdminRecipients(tx);
  await notify(tx, notified, {
    type: BREAK_GLASS_ACTIVATED,
    accountId: account.id,
    grantId: grant.id,
  });
  return {
    adminId: account.id,
    grantId: grant.id,
    expiresAt: grant.expires_at,
    notified,
    before: { status: 'suspended' },
    after: { status: 'active', grant_id: grant.id, expires_at: grant.expires_at },
    plain: ['status', 'grant_id', 'expires_at'],
  };
};

export interface BreakGlassClosed {
  adminId: string;
  grantId: string;
  incidentId: string;
  /** Sessions ended, for `session.revoked` once the transaction has committed. */
  sessionsEnded: number;
  notified: string[];
}

/**
 * Closes the account (point 15): the grant revoked (and any other grant it holds), every session ended, the account suspended
 * with `lock_reason = 'break_glass_close'` and a password change due, an incident opened for
 * review with links to the grant and the audit range, every super admin told. Writes
 * `breakglass.close` and `security.incident.create`. Refuses `not_open` when no grant is open.
 */
export const closeBreakGlass = async (
  tx: Tx,
  input: { closedBy: string | null; cause: 'closed' | 'expired'; audit: BreakGlassAudit },
): Promise<BreakGlassClosed> => {
  const account = await breakGlassAccount(tx, true);
  if (!account) throw new BreakGlassRefused('no_account');
  const grant = await openBreakGlassGrant(tx, account.id);
  if (!grant) throw new BreakGlassRefused('not_open');
  // Every grant of the account, not only the break-glass one: none may outlive the close.
  const revoked = await tx.execute<{ id: string; closed_at: string }>(sql`
    UPDATE admin_user_roles SET revoked_at = now(), revoked_by = ${input.closedBy}::uuid
    WHERE admin_id = ${account.id}::uuid AND revoked_at IS NULL
    RETURNING id::text AS id,
      to_char(revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS closed_at`);
  const closed = revoked.find((row) => row.id === grant.id);
  const otherGrantsRevoked = revoked.length - 1;
  const sessions = await tx.execute(sql`
    UPDATE admin_sessions SET revoked_at = now(), revoke_reason = 'break_glass_close'
    WHERE admin_id = ${account.id}::uuid AND revoked_at IS NULL RETURNING id`);
  const links = [
    { type: 'admin_user_role', id: grant.id },
    {
      type: 'admin_audit_range',
      admin_id: account.id,
      from: grant.granted_at,
      to: closed!.closed_at,
    },
  ];
  const [incident] = await tx.execute<{ id: string; public_ref: string }>(sql`
    INSERT INTO security_incidents (title, severity, category, created_by, links)
    VALUES (${BREAK_GLASS_INCIDENT.title}, ${BREAK_GLASS_INCIDENT.severity},
            ${BREAK_GLASS_INCIDENT.category}, ${input.closedBy}::uuid,
            ${JSON.stringify(links)}::jsonb)
    RETURNING id::text AS id, public_ref`);
  await tx.execute(sql`
    UPDATE admin_users SET status = 'suspended', locked_at = now(),
      locked_by = ${input.closedBy}::uuid, lock_reason = 'break_glass_close',
      lock_incident_id = ${incident!.id}::uuid, password_change_required = true
    WHERE id = ${account.id}::uuid`);
  const notified = await superAdminRecipients(tx);
  await notify(tx, notified, {
    type: BREAK_GLASS_CLOSED,
    accountId: account.id,
    grantId: grant.id,
  });
  await input.audit({
    action: 'security.incident.create',
    targetType: 'security_incident',
    targetId: incident!.id,
    after: { public_ref: incident!.public_ref, ...BREAK_GLASS_INCIDENT },
    plain: ['public_ref', 'title', 'severity', 'category'],
  });
  await input.audit({
    action: 'breakglass.close',
    targetType: 'admin_user',
    targetId: account.id,
    before: { status: account.status },
    after: {
      status: 'suspended',
      cause: input.cause,
      grant_id: grant.id,
      incident_id: incident!.id,
      sessions_ended: sessions.length,
      other_grants_revoked: otherGrantsRevoked,
    },
    plain: ['status', 'cause', 'grant_id', 'incident_id', 'sessions_ended', 'other_grants_revoked'],
  });
  return {
    adminId: account.id,
    grantId: grant.id,
    incidentId: incident!.id,
    sessionsEnded: sessions.length,
    notified,
  };
};

/** True when the account's open grant has passed `expires_at`: the expiry job closes it. */
export const breakGlassExpired = async (tx: Tx): Promise<boolean> => {
  const rows = await tx.execute(sql`
    SELECT 1 FROM admin_user_roles g JOIN admin_users u ON u.id = g.admin_id
    WHERE u.is_break_glass AND g.is_break_glass AND g.revoked_at IS NULL
      AND g.expires_at <= now()
    LIMIT 1`);
  return rows.length > 0;
};
