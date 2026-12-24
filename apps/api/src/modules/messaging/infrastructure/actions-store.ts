import { deleteMessage, markRead, withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { ActionsStore, ReactionTarget } from '../application/actions-ports';

// The conversation actions on PostgreSQL (MOD-08-API-07, P-0451), as the member: the read position
// and the delete through migration 0087's definer functions; the settings and reactions on the
// member's own rows under 0071's and 0074's policies.

const iso = (column: string) =>
  sql`to_char(${sql.identifier(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const postgresActionsStore = (database: Database): ActionsStore => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);

  return {
    readContext: (memberId, conversationId) =>
      as(memberId, async (tx) => {
        const [row] = await tx.execute<{
          other: string;
          state: string;
          receipts: boolean;
          blocked: boolean;
        }>(sql`
          SELECT x.other, x.state,
                 coalesce(x.own_choice, (SELECT s.send_read_receipts FROM user_settings s
                                          WHERE s.user_id = ${memberId}::uuid), true) AS receipts,
                 is_blocked_pair(${memberId}::uuid, x.other::uuid) AS blocked
            FROM (SELECT CASE WHEN c.user_a = ${memberId}::uuid THEN c.user_b ELSE c.user_a END::text
                           AS other,
                         c.state::text AS state, cp.send_read_receipts AS own_choice
                    FROM conversations c
                    JOIN conversation_participants cp
                      ON cp.conversation_id = c.id AND cp.user_id = ${memberId}::uuid
                   WHERE c.id = ${conversationId}::uuid) x`);
        return row
          ? {
              otherUserId: row.other,
              state: row.state,
              readerSendsReceipts: row.receipts,
              blocked: row.blocked,
            }
          : null;
      }),

    markRead: (memberId, conversationId, messageId) =>
      as(memberId, (tx) => markRead(tx, { conversationId, userId: memberId, messageId })),

    patchSettings: (memberId, conversationId, patch) =>
      as(memberId, async (tx) => {
        const sets = [
          ...(patch.muted === undefined
            ? []
            : [sql`muted_until = ${patch.muted ? sql`'infinity'::timestamptz` : sql`NULL`}`]),
          ...(patch.archived === undefined
            ? []
            : [sql`archived_at = ${patch.archived ? sql`now()` : sql`NULL`}`]),
          ...(patch.send_read_receipts === undefined
            ? []
            : [sql`send_read_receipts = ${patch.send_read_receipts}::boolean`]),
        ];
        const rows = await tx.execute<{ ok: number }>(sql`
          UPDATE conversation_participants SET ${sql.join(sets, sql`, `)}
           WHERE conversation_id = ${conversationId}::uuid AND user_id = ${memberId}::uuid
          RETURNING 1 AS ok`);
        return rows.length === 1;
      }),

    reactionTarget: (memberId, messageId) =>
      as(memberId, async (tx) => {
        const [row] = await tx.execute<{
          id: string;
          conversation_id: string;
          created_at: string;
          other: string;
          writable: boolean;
        }>(sql`
          SELECT m.id::text AS id, m.conversation_id::text AS conversation_id,
                 m.created_at::text AS created_at,
                 (CASE WHEN c.user_a = ${memberId}::uuid THEN c.user_b ELSE c.user_a END)::text AS other,
                 (m.deleted_at IS NULL AND c.state = 'open' AND cp.read_only_reason IS NULL
                  AND cp.hidden_at IS NULL
                  AND NOT is_blocked_pair(c.user_a, c.user_b)) AS writable
            FROM messages m
            JOIN conversations c ON c.id = m.conversation_id
            JOIN conversation_participants cp
              ON cp.conversation_id = m.conversation_id AND cp.user_id = ${memberId}::uuid
           WHERE m.id = ${messageId}::uuid`);
        return row
          ? ({
              messageId: row.id,
              conversationId: row.conversation_id,
              createdAt: row.created_at,
              otherUserId: row.other,
              writable: row.writable,
            } satisfies ReactionTarget)
          : null;
      }),

    setReaction: (memberId, target, emoji) =>
      as(memberId, async (tx) => {
        // Rule 22 (P-0798): the same emoji again returns the stored row as it is.
        const [same] = await tx.execute<{
          message_id: string;
          user_id: string;
          emoji: string;
          created_at: string;
        }>(sql`
          SELECT message_id::text AS message_id, user_id::text AS user_id, emoji,
                 ${iso('created_at')} AS created_at
            FROM message_reactions
           WHERE conversation_id = ${target.conversationId}::uuid
             AND message_id = ${target.messageId}::uuid AND user_id = ${memberId}::uuid
             AND emoji = ${emoji}`);
        if (same) {
          return {
            messageId: same.message_id,
            userId: same.user_id,
            emoji: same.emoji,
            createdAt: same.created_at,
            replayed: true,
          };
        }
        await tx.execute(sql`
          DELETE FROM message_reactions
           WHERE conversation_id = ${target.conversationId}::uuid
             AND message_id = ${target.messageId}::uuid AND user_id = ${memberId}::uuid`);
        const [row] = await tx.execute<{
          message_id: string;
          user_id: string;
          emoji: string;
          created_at: string;
        }>(sql`
          INSERT INTO message_reactions (conversation_id, message_id, message_created_at, user_id, emoji)
          VALUES (${target.conversationId}::uuid, ${target.messageId}::uuid,
                  ${target.createdAt}::timestamptz, ${memberId}::uuid, ${emoji})
          RETURNING message_id::text AS message_id, user_id::text AS user_id, emoji,
                    ${iso('created_at')} AS created_at`);
        return {
          messageId: row!.message_id,
          userId: row!.user_id,
          emoji: row!.emoji,
          createdAt: row!.created_at,
          replayed: false,
        };
      }),

    removeReaction: (memberId, target) =>
      as(memberId, async (tx) => {
        const rows = await tx.execute(sql`
          DELETE FROM message_reactions
           WHERE conversation_id = ${target.conversationId}::uuid
             AND message_id = ${target.messageId}::uuid AND user_id = ${memberId}::uuid
          RETURNING 1`);
        return rows.length > 0;
      }),

    deleteMessage: (memberId, messageId) =>
      as(memberId, (tx) => deleteMessage(tx, { messageId, userId: memberId })),

    otherMember: (memberId, conversationId) =>
      as(memberId, async (tx) => {
        const [row] = await tx.execute<{ other: string }>(sql`
          SELECT (CASE WHEN c.user_a = ${memberId}::uuid THEN c.user_b ELSE c.user_a END)::text AS other
            FROM conversations c
            JOIN conversation_participants cp
              ON cp.conversation_id = c.id AND cp.user_id = ${memberId}::uuid
           WHERE c.id = ${conversationId}::uuid`);
        return row?.other ?? null;
      }),
  };
};
