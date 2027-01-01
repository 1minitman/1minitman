import {
  allowIdle,
  enqueueNotification,
  forgetEndedSessionsPushTokens,
  withMemberTx,
  type Database,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { denyListIdleMs } from '../../../platform/redis-timeouts';
import type { MemberPrincipal } from '../../../platform/auth/principals';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import { errorLabel, type Logger } from '../../../platform/logger';
import type { SessionTokens } from './token-sessions';

/*
 * `PUT /v1/me/password` (PM7; MOD-03-API-08, plan §4.1; GAP-MOD03-76). M+ at the route. The
 * current password is checked as at re-auth (rule 25): a locked account is refused first, and a
 * wrong password counts toward the L1 lockout. The new one passes the same rule and breach check
 * as E5 and reset. In one member transaction: the hash is replaced, the member's other sessions
 * (with `sign_out_others`) are locked, deny-listed and revoked as `password_changed`, and N19 is
 * queued. A deny-list failure rolls everything back and answers 503 with nothing changed.
 */

export interface PasswordChangeInput {
  currentPassword: string;
  newPassword: string;
  signOutOthers: boolean;
}

export interface PasswordChange {
  change(principal: MemberPrincipal, input: PasswordChangeInput): Promise<void>;
}

export interface PasswordChangeDeps {
  database: Database;
  /**
   * Re-auth's check (rule 25): 401 `unauthenticated` without an account, `locked` while paused,
   * and a wrong password counts toward the pause.
   */
  checkCurrent(memberId: string, password: string): Promise<void>;
  /** The new-password policy of E5 and reset; returns the Argon2id hash. */
  newPassword(raw: string): Promise<string>;
  tokens: Pick<SessionTokens, 'deny' | 'revoke'>;
  logger?: Logger;
}

/** The policy names the field `password`; this route's field is `new_password`. */
const onNewPassword = (error: unknown) => {
  if (!(error instanceof ProblemError) || error.code !== 'validation') return error;
  const errors: NonNullable<ProblemDetails['errors']> = error.details.errors ?? [];
  return new ProblemError('validation', {
    ...error.details,
    errors: errors.map((e) => (e.path === 'password' ? { ...e, path: 'new_password' } : e)),
  });
};

export const createPasswordChange = (deps: PasswordChangeDeps): PasswordChange => ({
  async change(principal, input) {
    const { memberId, sessionId } = principal;
    await deps.checkCurrent(memberId, input.currentPassword);
    let hash: string;
    try {
      hash = await deps.newPassword(input.newPassword);
    } catch (error) {
      throw onNewPassword(error);
    }
    await withMemberTx(deps.database, memberId, async (tx) => {
      await tx.execute(sql`
        UPDATE password_credentials
           SET password_hash = ${hash}, set_at = now(), breach_checked_at = now(),
               updated_at = now()
         WHERE user_id = ${memberId}::uuid`);
      if (input.signOutOthers) {
        const rows = await tx.execute<{ id: string }>(sql`
          SELECT id::text AS id FROM sessions
           WHERE user_id = ${memberId}::uuid AND revoked_at IS NULL AND id <> ${sessionId}::uuid
           FOR UPDATE`);
        const ids = rows.map((row) => row.id);
        if (ids.length > 0) {
          // P-1390: the deny list writes one Redis command per session inside this transaction;
          // P-1395 writes it after the commit.
          await allowIdle(tx, denyListIdleMs(ids.length), 'session deny list');
          try {
            await deps.tokens.deny(ids);
          } catch (error) {
            deps.logger?.error('session deny list not written, password change refused', {
              error: errorLabel(error),
            });
            throw new ProblemError('dependency_unavailable');
          }
          // The ended devices' push tokens go too (GAP-MOD03-87).
          await forgetEndedSessionsPushTokens(tx, memberId, ids);
          await deps.tokens.revoke(tx, { memberId, reason: 'password_changed', sessionIds: ids });
        }
      }
      // N19 "Your password was changed" (security, e-mail, past quiet hours); no variables.
      const [stamp] = await tx.execute<{ at: string }>(sql`
        SELECT (extract(epoch FROM set_at) * 1000)::bigint::text AS at
          FROM password_credentials WHERE user_id = ${memberId}::uuid`);
      await enqueueNotification(tx, {
        templateCode: 'N19',
        recipient: { kind: 'member', userId: memberId },
        params: {},
        dedupeKey: `n19:${memberId}:${stamp?.at ?? Date.now()}`,
      });
    });
  },
});
