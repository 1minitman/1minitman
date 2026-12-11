import { forgetDevicePushTokens, withMemberTx, type Database } from '@1minitman/db';
import type { SessionRevokeReason } from '@1minitman/db/schema';
import { sql } from 'drizzle-orm';
import type { MemberPrincipal } from '../../../platform/auth/principals';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { SessionTokens } from './token-sessions';

/*
 * Signing out (MOD-03-API-08; GAP-MOD03-22 (3), TRX-144). In one member transaction: lock the
 * sessions to end, put each on the deny list, then revoke them, so a session is never revoked
 * without being denied. A deny-list failure rolls the transaction back and answers 503 with
 * nothing changed; the client retries. If the commit fails after the deny, those sessions are
 * only refused for the deny entry's life, which is what the member asked for.
 *
 * The push tokens of each ended session's device go in the same transaction (MOD-11 GAP-MOD11-58,
 * TRX-175; `MOD-03-API-followup-forget-device-push`), so a signed-out phone is not notified and a
 * rollback keeps them. A device on which the member still has a live session keeps its tokens.
 */

export type SignOutScope =
  { kind: 'this' } | { kind: 'others' } | { kind: 'one'; sessionId: string };

export interface SignOut {
  /** `false` only for `one` when that session is not a live session of the member (404). */
  end(principal: MemberPrincipal, scope: SignOutScope): Promise<boolean>;
}

export const createSignOut = (deps: {
  database: Database;
  tokens: Pick<SessionTokens, 'deny' | 'revoke'>;
  logger?: Logger;
}): SignOut => ({
  async end(principal, scope) {
    const { memberId, sessionId } = principal;
    const reason: SessionRevokeReason = scope.kind === 'others' ? 'sign_out_others' : 'sign_out';
    const which =
      scope.kind === 'this'
        ? sql`AND id = ${sessionId}::uuid`
        : scope.kind === 'others'
          ? sql`AND id <> ${sessionId}::uuid`
          : sql`AND id = ${scope.sessionId}::uuid AND absolute_expires_at > now()`;
    return withMemberTx(deps.database, memberId, async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM sessions
         WHERE user_id = ${memberId}::uuid AND revoked_at IS NULL ${which}
         FOR UPDATE`);
      const ids = rows.map((row) => row.id);
      if (ids.length === 0) return scope.kind !== 'one';
      try {
        await deps.tokens.deny(ids);
      } catch (error) {
        deps.logger?.error('session deny list not written, sign-out refused', {
          error: error instanceof Error ? error.message : String(error),
        });
        throw new ProblemError('dependency_unavailable');
      }
      // Before the revoke, so a failed revoke rolls the token deletes back with it.
      const listed = sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
      const devices = await tx.execute<{ device_id: string }>(sql`
        SELECT DISTINCT ended.device_id::text AS device_id FROM sessions ended
         WHERE ended.id IN (${listed})
           AND ended.device_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM sessions live
              WHERE live.user_id = ${memberId}::uuid AND live.device_id = ended.device_id
                AND live.id NOT IN (${listed})
                AND live.revoked_at IS NULL AND live.absolute_expires_at > now())`);
      for (const { device_id: deviceId } of devices) {
        await forgetDevicePushTokens(tx, memberId, deviceId);
      }
      await deps.tokens.revoke(tx, { memberId, reason, sessionIds: ids });
      return true;
    });
  },
});
