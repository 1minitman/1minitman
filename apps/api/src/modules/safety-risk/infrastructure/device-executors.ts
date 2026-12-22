import { forgetEndedSessionsPushTokens, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { DEVICE_BAN_ACTION, DEVICE_TARGET, DEVICE_UNBAN_ACTION, USERS_BAN } from '../domain/risk';

// Device ban and its lifting (MOD-09-API-09b, P-0499; GAP-MOD09-06, TRX-026; [ADM A17]),
// registered with the MOD-01 approval engine: always four eyes under `users.ban`. The target is
// the device row (`risk_device/<fingerprint hash, 64 hex characters>`); the touched field is `banned_at`. No
// `scopeOf`: a device spans countries, so the target is global and only a global `users.ban`
// may decide (GAP-MOD09-71). A banned device is refused at sign-in, sign-up and refresh with
// `device_unavailable` (member-identity, P-0864, TRX-638), and the ban signs it out at once: every
// live session on the device ends here, in the approval's transaction (reason `admin`).

type Row = Record<string, unknown>;

/** The device's ban columns, locked: the comparison and the change run in one transaction. */
const lockDevice = async (tx: Tx, hash: string | null): Promise<Row | null> => {
  if (hash === null) return null;
  const [row] = (await tx.execute(sql`
    SELECT encode(fingerprint_hash, 'hex') AS fingerprint_hash,
           to_char(banned_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS banned_at,
           ban_reason, banned_by::text AS banned_by, ban_approval_id::text AS ban_approval_id
      FROM risk_devices WHERE fingerprint_hash = decode(${hash}, 'hex')
       FOR UPDATE`)) as unknown as Row[];
  return row ?? null;
};

/** Fields with no personal data in an audit row (rule 37); the hash and the reason are not. */
const PLAIN = ['banned_at', 'banned_by', 'ban_approval_id'] as const;

const banChange = z.object({ ban_reason: z.string().trim().min(5).max(500) }).strict();
type BanChange = z.infer<typeof banChange>;
const unbanChange = z.object({}).strict();
type UnbanChange = z.infer<typeof unbanChange>;

const illegal = (detail: string) => ({ code: 'illegal_state' as const, details: { detail } });

export const deviceBanExecutor: ApprovalExecutor<BanChange> = {
  action: DEVICE_BAN_ACTION,
  permissionKey: USERS_BAN,
  targetType: DEVICE_TARGET,
  parse: (change) => banChange.safeParse(change).data ?? null,
  async current(tx, hash) {
    const row = await lockDevice(tx, hash);
    return row ? { banned_at: row.banned_at } : null;
  },
  async check(tx, hash) {
    const row = await lockDevice(tx, hash);
    return row && row.banned_at !== null ? illegal('The device is already banned.') : null;
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const before = await lockDevice(tx, targetId);
    // A retry of this approval after a failure: already done is success.
    if (before && before.ban_approval_id === approvalId)
      return { before, after: before, plain: PLAIN };
    await tx.execute(sql`
      UPDATE risk_devices
         SET banned_at = now(), ban_reason = ${change.ban_reason},
             banned_by = ${requestedBy}::uuid, ban_approval_id = ${approvalId}::uuid
       WHERE fingerprint_hash = decode(${targetId}, 'hex')`);
    // P-0864: the device's live sessions end with the ban, and their push tokens with them
    // (a refresh then meets the revoked session first, so it cannot forget them later).
    const ended = await tx.execute<{ id: string; user_id: string }>(sql`
      UPDATE sessions SET revoked_at = now(), revoke_reason = 'admin'
       WHERE revoked_at IS NULL
         AND device_id IN (SELECT id FROM devices
                            WHERE fingerprint_hash = decode(${targetId}, 'hex'))
      RETURNING id::text AS id, user_id::text AS user_id`);
    const byMember = new Map<string, string[]>();
    for (const row of ended)
      byMember.set(row.user_id, [...(byMember.get(row.user_id) ?? []), row.id]);
    for (const [memberId, ids] of byMember) await forgetEndedSessionsPushTokens(tx, memberId, ids);
    return { before, after: await lockDevice(tx, targetId), plain: PLAIN };
  },
};

export const deviceUnbanExecutor: ApprovalExecutor<UnbanChange> = {
  action: DEVICE_UNBAN_ACTION,
  permissionKey: USERS_BAN,
  targetType: DEVICE_TARGET,
  parse: (change) => unbanChange.safeParse(change ?? {}).data ?? null,
  async current(tx, hash) {
    const row = await lockDevice(tx, hash);
    return row ? { banned_at: row.banned_at } : null;
  },
  async check(tx, hash) {
    const row = await lockDevice(tx, hash);
    return row && row.banned_at === null ? illegal('The device is not banned.') : null;
  },
  async execute(tx, { targetId }) {
    const before = await lockDevice(tx, targetId);
    // Lifted already (a retry): nothing to change.
    if (!before || before.banned_at === null) return { before, after: before, plain: PLAIN };
    await tx.execute(sql`
      UPDATE risk_devices
         SET banned_at = NULL, ban_reason = NULL, banned_by = NULL, ban_approval_id = NULL
       WHERE fingerprint_hash = decode(${targetId}, 'hex')`);
    return { before, after: await lockDevice(tx, targetId), plain: PLAIN };
  },
};

/** Registers the two executors with the MOD-01 engine; called once at start-up. */
export const registerRiskExecutors = (registry: ApprovalRegistry): void => {
  registry.register(deviceBanExecutor);
  registry.register(deviceUnbanExecutor);
};
