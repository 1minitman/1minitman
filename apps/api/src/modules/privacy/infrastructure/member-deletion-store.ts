import {
  enqueueNotification,
  forgetEndedSessionsPushTokens,
  withMemberTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import { formatMediumDate } from '@1minitman/i18n';
import { sql } from 'drizzle-orm';
import type { KeptStatus, MemberDeletionStore, MemberDeletionTx } from '../application/ports';
import {
  DELETION_REVOKE_REASON,
  deletionRefusal,
  STORE_WARNING_STATUSES,
  STORE_PROVIDERS,
} from '../domain/deletions';

// The member side of deletion on PostgreSQL as `app_api` (MOD-16-API-04, migration 0196). The
// member writes `account_deletions`, `users.status` and the profile's hide only through
// request_account_deletion() and cancel_account_deletion(), definers with the 0007 actor guard
// (roles.sql takes the table writes back). Every query names the member's own id.

const list = (values: readonly string[]) => `{${values.join(',')}}`;

const refused = (error: unknown): never => {
  throw deletionRefusal(error) ?? error;
};

/** MOD-03's session revocation (the token service's `revoke`), in the caller's transaction. */
export type RevokeSessions = (
  tx: Tx,
  input: { memberId: string; reason: typeof DELETION_REVOKE_REASON; sessionIds: string[] },
) => Promise<string[]>;

const deletionTx = (tx: Tx, memberId: string, revoke: RevokeSessions): MemberDeletionTx => ({
  async storeSubscriptionLive() {
    const [row] = await tx.execute<{ live: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM subscriptions
         WHERE user_id = ${memberId}::uuid
           AND provider = ANY(${list(STORE_PROVIDERS)}::payment_provider_t[])
           AND status = ANY(${list(STORE_WARNING_STATUSES)}::subscription_status_t[])) AS live`);
    return row?.live === true;
  },

  async schedule({ reasons, note, storyOptIn, reauthMethod, storeWarned }) {
    try {
      const [row] = await tx.execute<{ due: string | Date }>(sql`
        SELECT request_account_deletion(${memberId}::uuid, ${list(reasons)}::text[], ${note}::text,
                                        ${storyOptIn}::boolean, ${reauthMethod}::text,
                                        ${storeWarned}::boolean, 'member') AS due`);
      return new Date(row!.due);
    } catch (error) {
      return refused(error);
    }
  },

  async liveSessions() {
    const rows = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM sessions
       WHERE user_id = ${memberId}::uuid AND revoked_at IS NULL
       ORDER BY id
       FOR UPDATE`);
    return rows.map((row) => row.id);
  },

  async endSessions(sessionIds) {
    if (sessionIds.length === 0) return;
    // The ended devices' push tokens go too (GAP-MOD03-87), as at a password change.
    await forgetEndedSessionsPushTokens(tx, memberId, sessionIds);
    await revoke(tx, { memberId, reason: DELETION_REVOKE_REASON, sessionIds });
  },

  async queueNotice(scheduledFor) {
    // N20 "Deletion requested" (day 0; e-mail, [SQL] notification_templates; `deletion.remind`
    // sends day 7, MOD-16-WRK-02): its one argument is the date. One per request. Literal code and params, so the TRX-176 scan reads the call.
    // The date is a medium date in the member's locale and zone (1MM-STD-17 §6; P-1083).
    const [member] = await tx.execute<{ locale: string; tz: string }>(sql`
      SELECT u.locale::text AS locale, coalesce(p.timezone, 'Africa/Lagos') AS tz
        FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE u.id = ${memberId}::uuid`);
    await enqueueNotification(tx, {
      templateCode: 'N20',
      recipient: { kind: 'member', userId: memberId },
      params: { date: formatMediumDate(scheduledFor, member?.locale ?? 'en', member?.tz) },
      dedupeKey: `n20:${memberId}:${scheduledFor.getTime()}`,
    });
  },
});

export const postgresMemberDeletionStore = (
  database: Database,
  revoke: RevokeSessions,
): MemberDeletionStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(deletionTx(tx, memberId, revoke))),

  async keep(memberId) {
    try {
      return await withMemberTx(database, memberId, async (tx) => {
        await tx.execute(sql`SELECT cancel_account_deletion(${memberId}::uuid)`);
        // The status the Keep put back, for the account signal (P-0801).
        const [row] = await tx.execute<{ status: KeptStatus }>(
          sql`SELECT status::text AS status FROM users WHERE id = ${memberId}::uuid`,
        );
        return row!.status;
      });
    } catch (error) {
      return refused(error);
    }
  },
});
