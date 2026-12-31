import { enqueueNotification, withMemberTx, type Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { inetOrNull } from '../../../platform/http/inet';
import { withTimeout } from '../../../platform/realtime';
import type { LiveNumber } from '../../../platform/settings';
import {
  RESETTABLE_STATUSES,
  type ResetAccount,
  type ResetGrant,
  type ResetStore,
  type ResetTokens,
} from '../application/password-reset';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// PostgreSQL and Redis side of password reset (MOD-03-API-05; GAP-MOD03-23, TRX-143).

/** N19 "Password changed" [TR §13.1], queued with the change. */
export const PASSWORD_CHANGED_TEMPLATE = 'N19';

export const createResetStore = (database: Database): ResetStore => ({
  async findAccount(email) {
    const [row] = await database.db.execute<{ id: string; status: string; locale: string }>(sql`
      SELECT id::text AS id, status::text AS status, locale::text AS locale
        FROM users WHERE id = member_id_by_email(${email}) AND status <> 'deleted'`);
    return row
      ? { userId: row.id, status: row.status, locale: row.locale as ResetAccount['locale'] }
      : null;
  },

  async recordRequest(input) {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO password_resets (user_id, otp_challenge_id, requested_ip, source)
      VALUES (${input.userId}::uuid, ${input.challengeId}::uuid, ${inetOrNull(input.ip)}::inet, 'forgot')
      RETURNING id::text AS id`);
    return row!.id;
  },

  async resetForChallenge(challengeId) {
    const [row] = await database.db.execute<{ id: string; user_id: string | null }>(sql`
      SELECT id::text AS id, user_id::text AS user_id FROM password_resets
       WHERE otp_challenge_id = ${challengeId}::uuid AND completed_at IS NULL
       ORDER BY requested_at DESC LIMIT 1`);
    return row ? { resetId: row.id, userId: row.user_id } : null;
  },

  complete: (grant, passwordHash) =>
    withMemberTx(database, grant.userId, async (tx) => {
      // The status is read again under a row lock: a member suspended, banned or deleted since
      // start may not reset, and a status change waits for this transaction (TRX-143 E).
      const [user] = await tx.execute<{ status: string }>(sql`
        SELECT status::text AS status FROM users WHERE id = ${grant.userId}::uuid FOR UPDATE`);
      if (!user || !(RESETTABLE_STATUSES as readonly string[]).includes(user.status)) return false;
      const done = await tx.execute(sql`
        UPDATE password_resets SET completed_at = now(), signed_out_others = true
         WHERE id = ${grant.resetId}::uuid AND user_id = ${grant.userId}::uuid
           AND completed_at IS NULL
        RETURNING id`);
      if (done.length === 0) return false;
      // Rule 1: a provider-only member gains a password here; `must_change` is cleared.
      await tx.execute(sql`
        INSERT INTO password_credentials (user_id, password_hash, set_at, breach_checked_at,
                                          must_change)
        VALUES (${grant.userId}::uuid, ${passwordHash}, now(), now(), false)
        ON CONFLICT (user_id) DO UPDATE
          SET password_hash = EXCLUDED.password_hash, set_at = now(),
              breach_checked_at = now(), must_change = false`);
      await enqueueNotification(tx, {
        templateCode: PASSWORD_CHANGED_TEMPLATE,
        recipient: { kind: 'member', userId: grant.userId },
        dedupeKey: `password_reset:${grant.resetId}`,
      });
      return true;
    }),
});

export const resetTokenKey = (token: string) =>
  `reset:${createHash('sha256').update(token).digest('hex')}`;

/** A reset token is 43 base64url characters; anything else is not looked up. */
const RESET_TOKEN = /^[A-Za-z0-9_-]{43}$/;

const parseGrant = (value: unknown): ResetGrant | null => {
  if (typeof value !== 'string') return null;
  const [resetId, userId] = value.split(':');
  return resetId && userId ? { resetId, userId } : null;
};

/**
 * P-1022 (TRX-798): every command has the live `vendors.redis.command_timeout_ms` (a number in
 * tests). A timeout rejects like any Redis failure, so `peek` and `take` never yield a grant and
 * the reset is refused: fail closed.
 */
export const createRedisResetTokens = (
  redis: Pick<RedisClient, 'set' | 'get' | 'send'>,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
): ResetTokens => ({
  async issue(grant, ttlSeconds) {
    const token = randomBytes(32).toString('base64url');
    await withTimeout(
      redis.set(resetTokenKey(token), `${grant.resetId}:${grant.userId}`, 'EX', ttlSeconds),
      timeoutMs,
      'reset token write',
    );
    return token;
  },
  async peek(token) {
    if (!RESET_TOKEN.test(token)) return null;
    return parseGrant(
      await withTimeout(redis.get(resetTokenKey(token)), timeoutMs, 'reset token read'),
    );
  },
  async take(token) {
    if (!RESET_TOKEN.test(token)) return null;
    return parseGrant(
      await withTimeout(
        redis.send('GETDEL', [resetTokenKey(token)]),
        timeoutMs,
        'reset token take',
      ),
    );
  },
});
