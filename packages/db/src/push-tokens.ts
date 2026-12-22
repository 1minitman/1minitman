import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// MOD-11-API-02: a member's push tokens (`push_tokens` [SQL]; MOD-11 rules 11, 12; TRX-175;
// GAP-MOD11-57 to -61). `push_tokens` has no row-level security, so every statement here names
// the member it acts for; the API, MOD-03's sign-out and the worker share these functions.

/** The permissions a push is sent under: `denied` is kept for NT1 and never sent to (GAP-MOD11-59). */
export const PUSH_SENDABLE_PERMISSIONS = ['granted', 'provisional'] as const;

export interface RegisterPushTokenInput {
  memberId: string;
  /** The signed-in session: its device is the token's device, never a value of the request. */
  sessionId: string;
  token: string;
  platform: 'ios' | 'android';
  osPermission: 'granted' | 'denied' | 'provisional';
}

export interface PushTokenRecord {
  id: string;
  deviceId: string | null;
  platform: 'ios' | 'android';
  osPermission: 'granted' | 'denied' | 'provisional';
  isActive: boolean;
  /** ISO 8601, UTC. */
  createdAt: string;
}

type Row = Record<string, unknown>;

const recordOf = (row: Row): PushTokenRecord => ({
  id: String(row.id),
  deviceId: row.device_id === null ? null : String(row.device_id),
  platform: row.platform as PushTokenRecord['platform'],
  osPermission: row.os_permission as PushTokenRecord['osPermission'],
  isActive: row.is_active === true,
  createdAt: String(row.created_at),
});

/**
 * Records the token for the member on the session's device, in one upsert on the token
 * (GAP-MOD11-58): a token another account held moves to this member, an invalidated one is
 * active again, and the member's other tokens on the device are deleted (the OS rotated the
 * token; a rotated-away token is dead, and deleting it keeps one row per device).
 */
export const registerPushToken = async (
  tx: Tx,
  input: RegisterPushTokenInput,
): Promise<PushTokenRecord> => {
  const rows = await tx.execute<Row>(sql`
    INSERT INTO push_tokens (user_id, device_id, provider, token, platform, os_permission)
    VALUES (
      ${input.memberId},
      (SELECT device_id FROM sessions WHERE id = ${input.sessionId} AND user_id = ${input.memberId}),
      'expo', ${input.token}, ${input.platform}::platform_t, ${input.osPermission})
    ON CONFLICT (token) DO UPDATE SET
      user_id = excluded.user_id,
      device_id = excluded.device_id,
      provider = excluded.provider,
      platform = excluded.platform,
      os_permission = excluded.os_permission,
      is_active = true,
      invalidated_at = NULL
    RETURNING id, device_id, platform::text AS platform, os_permission, is_active,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`);
  const record = recordOf(rows[0]!);
  if (record.deviceId !== null) {
    await tx.execute(sql`
      DELETE FROM push_tokens
      WHERE user_id = ${input.memberId} AND device_id = ${record.deviceId} AND id <> ${record.id}`);
  }
  return record;
};

/** Deletes the member's own token; another account's token or an unknown one is left as it is. */
export const forgetPushToken = async (tx: Tx, memberId: string, token: string): Promise<void> => {
  await tx.execute(sql`DELETE FROM push_tokens WHERE token = ${token} AND user_id = ${memberId}`);
};

/**
 * Deletes every token of one of the member's devices: for MOD-03's sign-out and session revoke,
 * in their own transaction (the wiring is a follow-up task). Answers how many went.
 */
export const forgetDevicePushTokens = async (
  tx: Tx,
  memberId: string,
  deviceId: string,
): Promise<number> => {
  const rows = await tx.execute<Row>(sql`
    DELETE FROM push_tokens WHERE user_id = ${memberId} AND device_id = ${deviceId} RETURNING id`);
  return rows.length;
};

/**
 * Deletes the member's push tokens of the devices of sessions being ended (MOD-03
 * GAP-MOD03-87; MOD-11 GAP-MOD11-58): sign-out, a password change that ends the other sessions,
 * refresh-token reuse, a "This wasn't me" answer. An approved A17 device ban (P-0864) is the one
 * path by which staff end a member's session; any future one must call this too. Suspension and deletion do not. A device on which the member keeps another live session,
 * one not in `sessionIds`, keeps its tokens; another member's session on the same phone does not
 * count. Call it in the transaction that ends the sessions, before or after the revoke. Answers
 * how many tokens went.
 */
export const forgetEndedSessionsPushTokens = async (
  tx: Tx,
  memberId: string,
  sessionIds: readonly string[],
): Promise<number> => {
  if (sessionIds.length === 0) return 0;
  const listed = sql.join(
    sessionIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const devices = await tx.execute<Row>(sql`
    SELECT DISTINCT ended.device_id::text AS device_id FROM sessions ended
     WHERE ended.user_id = ${memberId}::uuid AND ended.id IN (${listed})
       AND ended.device_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sessions live
          WHERE live.user_id = ${memberId}::uuid AND live.device_id = ended.device_id
            AND live.id NOT IN (${listed})
            AND live.revoked_at IS NULL AND live.absolute_expires_at > now())`);
  let forgotten = 0;
  for (const row of devices) {
    forgotten += await forgetDevicePushTokens(tx, memberId, String(row.device_id));
  }
  return forgotten;
};

/** The member's tokens a push may go to: active, and a permission that allows it. Newest first. */
export const sendablePushTokens = async (
  tx: Tx,
  memberId: string,
): Promise<{ id: string; token: string }[]> => {
  const rows = await tx.execute<Row>(sql`
    SELECT id, token FROM push_tokens
    WHERE user_id = ${memberId} AND is_active
      AND os_permission IN ('granted', 'provisional')
    ORDER BY created_at DESC, id DESC`);
  return rows.map((row) => ({ id: String(row.id), token: String(row.token) }));
};

/** What the vendor answered for one token, as far as the token's row is concerned. */
export type PushOutcome = 'delivered' | 'not_registered' | 'other';

/**
 * Records the vendor's answers on the token rows: a delivered push sets `last_success_at`; a
 * token the vendor no longer knows stops for good (rule 12: `is_active` false, `invalidated_at`
 * now, never retried). Any other answer leaves the row as it is. Push receipts (WRK-02) answer
 * through the same function.
 */
export const recordPushOutcomes = async (
  tx: Tx,
  outcomes: readonly { token: string; outcome: PushOutcome }[],
): Promise<void> => {
  const tokensOf = (outcome: PushOutcome) =>
    outcomes.filter((o) => o.outcome === outcome).map((o) => o.token);
  const delivered = tokensOf('delivered');
  const gone = tokensOf('not_registered');
  if (delivered.length > 0) {
    await tx.execute(sql`
      UPDATE push_tokens SET last_success_at = now()
      WHERE token IN (${sql.join(
        delivered.map((t) => sql`${t}`),
        sql`, `,
      )})`);
  }
  if (gone.length > 0) {
    await tx.execute(sql`
      UPDATE push_tokens SET is_active = false, invalidated_at = now()
      WHERE token IN (${sql.join(
        gone.map((t) => sql`${t}`),
        sql`, `,
      )})`);
  }
};
