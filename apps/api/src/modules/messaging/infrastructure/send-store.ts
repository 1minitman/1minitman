import {
  recordMessageFailure,
  sendMessage,
  withMemberTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { SendContext, SendStore } from '../application/send-ports';
import { mediaNotReady } from './media-readiness';
import {
  EARLY_MESSAGE_COUNT_DEFAULT,
  MESSAGE_MAX_CHARS_DEFAULT,
  positiveInt,
} from '../domain/send';

// The chat send on PostgreSQL (MOD-08-API-06, P-0450), as the member: the context read under
// 0071's participant policies, then migration 0084's definer functions. No body is logged here.

const KEYS = ['chat.message_max_chars', 'chat.early_message_count'];

export const postgresSendStore = (database: Database): SendStore => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  return {
    mediaNotReady: (memberId, mediaIds) =>
      as(memberId, (tx) => mediaNotReady(tx, memberId, mediaIds, ['chat_image', 'chat_voice'])),
    voiceTranscript: (memberId, mediaId) =>
      as(memberId, async (tx) => {
        const [row] = await tx.execute<{ transcript: string | null }>(sql`
          SELECT transcript FROM media_assets
           WHERE id = ${mediaId}::uuid AND user_id = ${memberId}::uuid AND kind = 'chat_voice'
             AND deleted_at IS NULL`);
        return row?.transcript ?? null;
      }),
    context: (memberId, conversationId) =>
      as(memberId, async (tx): Promise<SendContext | null> => {
        const [row] = await tx.execute<{ other: string; message_count: number }>(sql`
          SELECT CASE WHEN c.user_a = ${memberId}::uuid THEN c.user_b ELSE c.user_a END::text AS other,
                 c.message_count
            FROM conversations c
            JOIN conversation_participants cp
              ON cp.conversation_id = c.id AND cp.user_id = ${memberId}::uuid
           WHERE c.id = ${conversationId}::uuid`);
        if (!row) return null;
        const settings = await tx.execute<{ key: string; value: unknown }>(sql`
          SELECT key, value FROM remote_config WHERE key = ANY(${`{${KEYS.join(',')}}`}::text[])`);
        const value = new Map(settings.map((s) => [s.key, s.value]));
        return {
          otherUserId: row.other,
          messageCount: Number(row.message_count),
          maxChars: positiveInt(value.get('chat.message_max_chars'), MESSAGE_MAX_CHARS_DEFAULT),
          earlyCount: positiveInt(
            value.get('chat.early_message_count'),
            EARLY_MESSAGE_COUNT_DEFAULT,
          ),
        };
      }),
    send: (memberId, input) => as(memberId, (tx) => sendMessage(tx, input)),
    recordFailure: async (memberId, input) => {
      await as(memberId, (tx) => recordMessageFailure(tx, input));
    },
  };
};
