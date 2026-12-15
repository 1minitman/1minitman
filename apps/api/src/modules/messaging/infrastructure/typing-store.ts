import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { TYPING_TTL_SECONDS, type LocaleOf, type TypingStore } from '../application/socket-ports';
import type { PresenceRedis } from './intro-store';

// The typing line and the member's locale (MOD-08-API-10, P-0454). The check runs as the member
// under 0071's policies; the line is a Redis key only, never stored in Postgres.

/** `typing:{conversation_id}:{user_id}` (contract, plan §3.3). */
export const typingKey = (conversationId: string, userId: string) =>
  `typing:${conversationId}:${userId}`;

export const typingStore = (database: Database, redis: PresenceRedis): TypingStore => ({
  typingPeer: (memberId, conversationId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ other: string; blocked: boolean }>(sql`
        SELECT x.other, is_blocked_pair(${memberId}::uuid, x.other::uuid) AS blocked
          FROM (SELECT (CASE WHEN c.user_a = ${memberId}::uuid THEN c.user_b ELSE c.user_a END)::text
                         AS other
                  FROM conversations c
                  JOIN conversation_participants cp
                    ON cp.conversation_id = c.id AND cp.user_id = ${memberId}::uuid
                 WHERE c.id = ${conversationId}::uuid AND c.state = 'open'
                   AND cp.read_only_reason IS NULL AND cp.hidden_at IS NULL) x`);
      return row && !row.blocked ? row.other : null;
    }),
  start: async (conversationId, memberId) =>
    (await redis.send('SET', [
      typingKey(conversationId, memberId),
      '1',
      'EX',
      String(TYPING_TTL_SECONDS),
      'NX',
    ])) !== null ||
    // Already set: refresh its life, publish nothing.
    (await redis
      .send('EXPIRE', [typingKey(conversationId, memberId), String(TYPING_TTL_SECONDS)])
      .then(() => false)),
  stop: async (conversationId, memberId) =>
    Number(await redis.send('DEL', [typingKey(conversationId, memberId)])) > 0,
});

/** The member's `users.locale`, as the member (their own row); 'en' when it cannot be read. */
export const postgresLocaleOf =
  (database: Database): LocaleOf =>
  (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ locale: string }>(
        sql`SELECT locale::text AS locale FROM users WHERE id = ${memberId}::uuid`,
      );
      return row?.locale ?? 'en';
    });
