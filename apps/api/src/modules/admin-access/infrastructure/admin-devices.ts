import type { Database, Tx } from '@1minitman/db';
import { adminMfaFactors, adminTrustedDevices, adminUsers } from '@1minitman/db/schema';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { defineKeysetList, type ListPage } from '../../../platform/pagination';
import type {
  ApprovalCheckRefusal,
  ApprovalExecutor,
  ApprovalRegistry,
} from '../application/approval-registry';
import type { AlertRaised } from '../application/security-alerts';
import type { AlertMailer } from './alert-mail';
import { writeAlert } from './alerts-repository';
import { MANAGE_PERMISSION } from './admin-management-executors';
import {
  contextOf,
  type ApprovalActor,
  type ApprovalEngine,
  type Refusal,
} from './approval-engine';
import { withAuditedAdminTx, type AuditContext } from './audit-writer';

// Trusted devices (MOD-01-API-09 (b), [ADM A03]; TRX-122). A device is one of the admin's own
// confirmed passkeys (`mfa_factor_id`); device certificates are not adopted (GAP-MOD01-34, decided
// 11 Dec 2026). What a holder of `admin.trusted_device_required_roles` without an approved device
// may reach is `device-enforcement.ts` (GAP-MOD01-59). Built here: the list, registration through an
// approval, its approval, rejection and cancellation, revocation, and `last_used_at` (stamped by
// `completeSignIn` when the device's passkey signs in).
//
// Registration is a request (`admin.device.register`, `admins.manage`): the device row is written
// pending in the request's transaction (`afterRequest`), approval sets `approved_by`, and a
// rejection or cancellation closes it (`onClosed`). A closed or revoked row also gets
// `revoked_at`, which frees its passkey for a new registration (`uq_admin_device_factor`).

export const REGISTER_ACTION = 'admin.device.register';
export const DEVICE_TARGET = 'admin_trusted_device';
export const DEVICE_PLATFORMS = [
  'macos',
  'windows',
  'linux',
  'chromeos',
  'ios',
  'android',
  'other',
] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];
export const DEVICE_STATUSES = [
  'pending',
  'active',
  'rejected',
  'cancelled',
  'expired',
  'revoked',
] as const;
export type DeviceStatus = (typeof DEVICE_STATUSES)[number];
/** `reject_reason` of a request its owner cancelled, or one that lapsed undecided. */
export const CANCELLED_REASON = 'cancelled';
export const EXPIRED_REASON = 'expired';

const LABEL_MAX = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The approval of a pending row can still be decided. */
const approvalOpen = (approvalId: SQL | string) => sql`EXISTS (
  SELECT 1 FROM admin_approvals a
  WHERE a.id = ${approvalId} AND a.status = 'pending' AND a.expires_at > now())`;

/** The device's status, from its own columns and its approval. */
const statusOf = sql<DeviceStatus>`CASE
  WHEN ${adminTrustedDevices.rejectedAt} IS NOT NULL THEN
    CASE ${adminTrustedDevices.rejectReason} WHEN ${CANCELLED_REASON} THEN 'cancelled'
      WHEN ${EXPIRED_REASON} THEN 'expired' ELSE 'rejected' END
  WHEN ${adminTrustedDevices.revokedAt} IS NOT NULL THEN 'revoked'
  WHEN ${adminTrustedDevices.approvedBy} IS NOT NULL THEN 'active'
  WHEN ${approvalOpen(sql`${adminTrustedDevices.approvalId}`)} THEN 'pending'
  ELSE 'expired' END`;

export interface DeviceChange extends Record<string, unknown> {
  mfa_factor_id: string;
  label: string;
  platform: DevicePlatform;
}

export const parseDeviceChange = (change: unknown): DeviceChange | null => {
  if (!change || typeof change !== 'object') return null;
  const { mfa_factor_id, label, platform } = change as Record<string, unknown>;
  if (typeof mfa_factor_id !== 'string' || !UUID.test(mfa_factor_id)) return null;
  if (typeof label !== 'string') return null;
  const trimmed = label.trim();
  if (trimmed.length < 1 || trimmed.length > LABEL_MAX) return null;
  if (typeof platform !== 'string' || !(DEVICE_PLATFORMS as readonly string[]).includes(platform)) {
    return null;
  }
  return { mfa_factor_id, label: trimmed, platform: platform as DevicePlatform };
};

/** A confirmed, unrevoked passkey, locked; null when it is not one (or not this admin's). */
export const usablePasskey = async (tx: Tx, factorId: string, adminId?: string) => {
  const [factor] = await tx
    .select({ id: adminMfaFactors.id, adminId: adminMfaFactors.adminId })
    .from(adminMfaFactors)
    .where(
      and(
        eq(adminMfaFactors.id, factorId),
        eq(adminMfaFactors.kind, 'webauthn'),
        sql`${adminMfaFactors.confirmedAt} IS NOT NULL`,
        isNull(adminMfaFactors.revokedAt),
        adminId ? eq(adminMfaFactors.adminId, adminId) : undefined,
      ),
    )
    .for('update');
  return factor ?? null;
};

/**
 * Pending rows of this passkey whose request can no longer be decided (it lapsed, or was closed
 * outside `onClosed`): closed as expired, so the passkey can be registered again.
 */
const closeLapsed = (tx: Tx, factorId: string) =>
  tx.execute(sql`
    UPDATE admin_trusted_devices d
    SET rejected_at = now(), reject_reason = ${EXPIRED_REASON}, revoked_at = now()
    WHERE d.mfa_factor_id = ${factorId}::uuid AND d.revoked_at IS NULL AND d.approved_by IS NULL
      AND NOT ${approvalOpen(sql`d.approval_id`)}`);

/** Another live device on this passkey: an approved one, or one waiting on an open request. */
const otherLiveDevice = async (tx: Tx, factorId: string, deviceId: string | null) => {
  const rows = await tx.execute(sql`
    SELECT 1 FROM admin_trusted_devices d
    WHERE d.mfa_factor_id = ${factorId}::uuid AND d.revoked_at IS NULL
      AND (${deviceId}::uuid IS NULL OR d.id <> ${deviceId}::uuid)
      AND (d.approved_by IS NOT NULL OR ${approvalOpen(sql`d.approval_id`)})
    LIMIT 1`);
  return rows.length > 0;
};

const lockDevice = async (tx: Tx, deviceId: string) => {
  const [row] = await tx
    .select({
      id: adminTrustedDevices.id,
      adminId: adminTrustedDevices.adminId,
      label: adminTrustedDevices.label,
      approvedBy: adminTrustedDevices.approvedBy,
      approvalId: adminTrustedDevices.approvalId,
      rejectedAt: adminTrustedDevices.rejectedAt,
      revokedAt: adminTrustedDevices.revokedAt,
    })
    .from(adminTrustedDevices)
    .where(eq(adminTrustedDevices.id, deviceId))
    .for('update');
  return row ?? null;
};

/** What the approval of a device tells: `new_trusted_device` (GAP-MOD01-59, TRX-186). */
export interface DeviceAlertDeps {
  /** N38 to the device's admin, queued in the approval's transaction. */
  mail?: AlertMailer;
  /** `security.alert` to the bell recipients' open tabs, after the commit. */
  alertRaised?: AlertRaised;
}

/** `admin.device.register`: a new row under no parent, written pending at request time. */
export const registerDeviceExecutor = (
  alerts: DeviceAlertDeps = {},
): ApprovalExecutor<DeviceChange> => ({
  action: REGISTER_ACTION,
  permissionKey: MANAGE_PERMISSION,
  targetType: DEVICE_TARGET,
  parse: parseDeviceChange,
  // The device's id is chosen by the request; nothing is touched before it, and while it waits
  // only its decision may change it. Any other state (decided, revoked) is not found.
  async current(tx, targetId) {
    if (!targetId) return null;
    const row = await lockDevice(tx, targetId);
    if (!row) return {};
    return row.approvedBy === null && row.revokedAt === null ? {} : null;
  },
  async check(tx, targetId, change): Promise<ApprovalCheckRefusal | null> {
    const device = targetId ? await lockDevice(tx, targetId) : null;
    const factor = await usablePasskey(tx, change.mfa_factor_id, device?.adminId);
    if (!factor) {
      return { code: 'illegal_state', details: { cause: 'passkey_unusable' } };
    }
    if (await otherLiveDevice(tx, change.mfa_factor_id, targetId)) {
      return { code: 'duplicate', details: { detail: 'this passkey is already a device' } };
    }
    return null;
  },
  async afterRequest(tx, { approvalId, targetId, change, requestedBy }) {
    if (!targetId) throw new Error('a device request needs its id');
    await closeLapsed(tx, change.mfa_factor_id);
    await tx.insert(adminTrustedDevices).values({
      id: targetId,
      adminId: requestedBy,
      label: change.label,
      platform: change.platform,
      mfaFactorId: change.mfa_factor_id,
      approvalId,
    });
  },
  async execute(tx, { approvalId, targetId, audit }) {
    if (!targetId) throw new Error('a device approval needs its id');
    // The decider, as the engine recorded it on the approval being executed.
    const [decision] = await tx.execute<{ decided_by: string }>(sql`
      SELECT decided_by::text AS decided_by FROM admin_approvals WHERE id = ${approvalId}::uuid`);
    if (!decision?.decided_by) throw new Error(`approval ${approvalId} has no decider`);
    const [device] = await tx
      .update(adminTrustedDevices)
      .set({ approvedBy: decision.decided_by, approvalId })
      .where(eq(adminTrustedDevices.id, targetId))
      .returning({ adminId: adminTrustedDevices.adminId });
    if (!device) throw new Error(`device ${targetId} is gone`);
    // A new device can sign in from now on: its admin and every manager hear of it on the bell,
    // and its admin by N38 (GAP-MOD01-59). Identifiers only; the label is the admin's own text.
    const raised = await writeAlert(
      tx,
      audit,
      {
        rule: 'new_trusted_device',
        adminId: device.adminId,
        ip: null,
        evidence: { device_id: targetId, approved_by: decision.decided_by },
      },
      alerts.mail,
    );
    return {
      before: { status: 'pending' },
      after: { status: 'active', approved_by: decision.decided_by },
      plain: ['status', 'approved_by'],
      ...(alerts.alertRaised ? { afterCommit: () => alerts.alertRaised!(raised) } : {}),
    };
  },
  async onClosed(tx, { targetId, status, note, closedBy, audit }) {
    if (!targetId) return;
    const closed = await tx
      .update(adminTrustedDevices)
      .set({
        rejectedAt: sql`now()`,
        rejectReason: status === 'cancelled' ? CANCELLED_REASON : note,
        revokedAt: sql`now()`,
        revokedBy: closedBy,
      })
      .where(
        and(
          eq(adminTrustedDevices.id, targetId),
          isNull(adminTrustedDevices.approvedBy),
          isNull(adminTrustedDevices.revokedAt),
        ),
      )
      .returning({ id: adminTrustedDevices.id });
    if (closed.length === 0) return;
    await audit({
      action: status === 'cancelled' ? 'admin.device.cancel' : 'admin.device.reject',
      targetType: DEVICE_TARGET,
      targetId,
      before: { status: 'pending' },
      after: { status: status === 'cancelled' ? 'cancelled' : 'rejected' },
      plain: ['status'],
    });
  },
});

export const registerDeviceExecutors = (
  registry: ApprovalRegistry,
  alerts: DeviceAlertDeps = {},
) => {
  registry.register(registerDeviceExecutor(alerts));
};

/** `GET /admin-devices`: newest first. Few rows per admin; `idx_admin_devices_live` serves. */
export const deviceList = defineKeysetList({
  list: 'admin.devices',
  sorts: {
    'registered_at:desc': {
      column: adminTrustedDevices.registeredAt,
      kind: 'timestamp',
      direction: 'desc',
    },
  },
  id: adminTrustedDevices.id,
});

export interface DeviceItem {
  id: string;
  admin: { id: string; display_name: string };
  label: string;
  platform: DevicePlatform;
  mfa_factor_id: string | null;
  status: DeviceStatus;
  registered_at: string;
  registered_ip: string | null;
  last_used_at: string | null;
  approval_id: string | null;
  approved_by: string | null;
  rejected_at: string | null;
  reject_reason: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

const iso = (value: Date | string | null) =>
  value === null ? null : new Date(value).toISOString();

const deviceColumns = {
  id: adminTrustedDevices.id,
  adminId: adminTrustedDevices.adminId,
  displayName: adminUsers.displayName,
  label: adminTrustedDevices.label,
  platform: adminTrustedDevices.platform,
  mfaFactorId: adminTrustedDevices.mfaFactorId,
  status: statusOf,
  registeredAt: adminTrustedDevices.registeredAt,
  registeredIp: adminTrustedDevices.registeredIp,
  lastUsedAt: adminTrustedDevices.lastUsedAt,
  approvalId: adminTrustedDevices.approvalId,
  approvedBy: adminTrustedDevices.approvedBy,
  rejectedAt: adminTrustedDevices.rejectedAt,
  rejectReason: adminTrustedDevices.rejectReason,
  revokedAt: adminTrustedDevices.revokedAt,
  revokedBy: adminTrustedDevices.revokedBy,
};

type DeviceRow = {
  id: string;
  adminId: string;
  displayName: string;
  label: string;
  platform: string;
  mfaFactorId: string | null;
  status: DeviceStatus;
  registeredAt: Date | string;
  registeredIp: string | null;
  lastUsedAt: Date | string | null;
  approvalId: string | null;
  approvedBy: string | null;
  rejectedAt: Date | string | null;
  rejectReason: string | null;
  revokedAt: Date | string | null;
  revokedBy: string | null;
};

const toItem = (row: DeviceRow): DeviceItem => ({
  id: row.id,
  admin: { id: row.adminId, display_name: row.displayName },
  label: row.label,
  platform: row.platform as DevicePlatform,
  mfa_factor_id: row.mfaFactorId,
  status: row.status,
  registered_at: iso(row.registeredAt) ?? '',
  registered_ip: row.registeredIp,
  last_used_at: iso(row.lastUsedAt),
  approval_id: row.approvalId,
  approved_by: row.approvedBy,
  rejected_at: iso(row.rejectedAt),
  reject_reason: row.rejectReason,
  revoked_at: iso(row.revokedAt),
  revoked_by: row.revokedBy,
});

/** A refusal found inside an audited transaction: thrown to roll it back, then answered. */
class DeviceRefusal extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
    this.name = 'DeviceRefusal';
  }
}

export interface DeviceListFilter {
  /** Another admin's devices: only with `admins.manage`. */
  adminId?: string;
  status?: DeviceStatus;
}

export const createAdminDevices = (deps: {
  database: Database;
  approvals: ApprovalEngine;
  /** The session passed a second step within the step-up window ([TR §7.2]). */
  recentlyVerified: (sessionId: string, at: Date) => Promise<boolean>;
  now?: () => Date;
  /** A new device id (UUIDv7, as the column's default). */
  newId?: () => string;
}) => {
  const { database, approvals } = deps;
  const { db } = database;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => Bun.randomUUIDv7());

  const manages = async (adminId: string) =>
    (
      await db.execute(sql`
        SELECT 1 FROM v_admin_effective_permissions
        WHERE admin_id = ${adminId}::uuid AND permission_key = ${MANAGE_PERMISSION} LIMIT 1`)
    ).length > 0;

  const stepUp = async (actor: ApprovalActor): Promise<Refusal | null> =>
    (await deps.recentlyVerified(actor.sessionId, now()))
      ? null
      : { ok: false, code: 'reauth_required' };

  return {
    /** Own devices for every admin; anyone's with `admins.manage`. */
    async list(
      readerId: string,
      query: { limit: number; cursor?: string; sort: string },
      filter: DeviceListFilter,
    ): Promise<(ListPage & { items: DeviceItem[] }) | Refusal> {
      const others = filter.adminId !== undefined && filter.adminId !== readerId;
      const all = filter.adminId === undefined && (await manages(readerId));
      if (others && !(await manages(readerId))) {
        return { ok: false, code: 'permission', details: { permission: MANAGE_PERMISSION } };
      }
      const owner = all ? undefined : (filter.adminId ?? readerId);
      const page = deviceList.plan(query);
      const rows = await db
        .select({ ...deviceColumns, cursor_key: page.key })
        .from(adminTrustedDevices)
        .innerJoin(adminUsers, eq(adminUsers.id, adminTrustedDevices.adminId))
        .where(
          and(
            owner ? eq(adminTrustedDevices.adminId, owner) : undefined,
            filter.status ? sql`${statusOf} = ${filter.status}` : undefined,
            page.where,
          ),
        )
        .orderBy(...page.orderBy)
        .limit(page.fetch);
      return page.toResponse(rows, ({ cursor_key: _key, ...row }) => toItem(row as DeviceRow));
    },

    /**
     * Asks for the admin's own passkey to become a trusted device (step-up, reason): 202 with
     * the request; the row waits as `pending` until a second admin decides.
     */
    async register(
      actor: ApprovalActor,
      input: { mfa_factor_id: string; label: string; platform: DevicePlatform; reason: string },
    ): Promise<{ ok: true; approvalId: string; expiresAt: Date; deviceId: string } | Refusal> {
      const refused = await stepUp(actor);
      if (refused) return refused;
      const own = await database.db.transaction((tx) =>
        usablePasskey(tx, input.mfa_factor_id, actor.adminId),
      );
      if (!own) {
        return {
          ok: false,
          code: 'validation',
          details: {
            errors: [
              {
                path: 'mfa_factor_id',
                code: 'not_passkey',
                message: 'not a confirmed passkey of yours',
              },
            ],
          },
        };
      }
      const deviceId = newId();
      const result = await approvals.request(actor, {
        action: REGISTER_ACTION,
        targetId: deviceId,
        change: {
          mfa_factor_id: input.mfa_factor_id,
          label: input.label,
          platform: input.platform,
        },
        reason: input.reason,
      });
      if (!result.ok) return result;
      // The address it was asked from ([ADM A03]); personal data, so not in the request payload.
      if (actor.caller.ip) {
        await db
          .update(adminTrustedDevices)
          .set({ registeredIp: actor.caller.ip })
          .where(eq(adminTrustedDevices.id, deviceId));
      }
      return { ...result, deviceId };
    },

    /**
     * Revokes an approved device at once, with no approval (TRX-026): its owner, or an admin
     * with `admins.manage`; step-up and a reason either way. A pending device is cancelled
     * through its request instead.
     */
    async revoke(
      actor: ApprovalActor,
      deviceId: string,
      reason: string,
    ): Promise<{ ok: true; device: DeviceItem } | Refusal> {
      const [peek] = await db
        .select({ adminId: adminTrustedDevices.adminId })
        .from(adminTrustedDevices)
        .where(eq(adminTrustedDevices.id, deviceId))
        .limit(1);
      if (!peek) return { ok: false, code: 'not_found' };
      const ownDevice = peek.adminId === actor.adminId;
      if (!ownDevice && !(await manages(actor.adminId))) {
        // Someone else's device is not shown to a non-manager, so it is not found either.
        return { ok: false, code: 'not_found' };
      }
      const refused = await stepUp(actor);
      if (refused) return refused;
      // An owner revokes under no permission; a manager under `admins.manage`.
      const context: AuditContext = ownDevice
        ? {
            actorKind: 'admin',
            adminId: actor.adminId,
            sessionId: actor.sessionId,
            reason,
            ...(actor.caller.ip ? { ip: actor.caller.ip } : {}),
            ...(actor.caller.userAgent ? { userAgent: actor.caller.userAgent } : {}),
            ...(actor.caller.requestId ? { requestId: actor.caller.requestId } : {}),
          }
        : contextOf(actor, MANAGE_PERMISSION, reason);
      // A refusal found under the lock is thrown, so the transaction (which must audit what it
      // writes) rolls back with nothing written, and answered here.
      const outcome = await withAuditedAdminTx(database, context, async (tx, audit) => {
        const row = await lockDevice(tx, deviceId);
        if (!row) throw new DeviceRefusal({ ok: false, code: 'not_found' });
        if (row.revokedAt !== null) {
          throw new DeviceRefusal({
            ok: false,
            code: 'illegal_state',
            details: { cause: 'not_active' },
          });
        }
        if (row.approvedBy === null) {
          throw new DeviceRefusal({
            ok: false,
            code: 'illegal_state',
            details: { cause: 'pending', approval_id: row.approvalId },
          });
        }
        await tx
          .update(adminTrustedDevices)
          .set({ revokedAt: sql`now()`, revokedBy: actor.adminId })
          .where(eq(adminTrustedDevices.id, deviceId));
        await audit({
          action: 'admin.device.revoke',
          targetType: DEVICE_TARGET,
          targetId: deviceId,
          before: { status: 'active' },
          after: { status: 'revoked', own: ownDevice },
          plain: ['status', 'own'],
        });
        return { ok: true as const };
      }).catch((error: unknown) => {
        if (error instanceof DeviceRefusal) return error.refusal;
        throw error;
      });
      if (!outcome.ok) return outcome;
      const [row] = await db
        .select(deviceColumns)
        .from(adminTrustedDevices)
        .innerJoin(adminUsers, eq(adminUsers.id, adminTrustedDevices.adminId))
        .where(eq(adminTrustedDevices.id, deviceId))
        .limit(1);
      if (!row) return { ok: false, code: 'not_found' };
      return { ok: true, device: toItem(row as DeviceRow) };
    },
  };
};

export type AdminDevices = ReturnType<typeof createAdminDevices>;
