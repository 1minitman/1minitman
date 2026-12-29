import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { createCursorCodec } from '../../../platform/pagination';
import type { ChatCodecs } from '../application/chat';
import type {
  ChatReader,
  ChatRow,
  MediaRow,
  MessageRow,
  OtherMemberRow,
  ParticipantRow,
  Position,
  SearchHitRow,
  WatermarkRow,
} from '../application/chat-ports';

// The chat reads on PostgreSQL (MOD-08-API-05, P-0449), as the member: 0071's participant policies
// (and profiles_read for the other member) decide every row. No query text is logged here.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A media asset id only when it is active and approved (MOD-04 rule 9). */
const usablePhoto = (mediaId: SQL) => sql`(
  SELECT a.id::text FROM media_assets a
   WHERE a.id = ${mediaId} AND a.status = 'active' AND a.moderation_status = 'approved'
     AND a.deleted_at IS NULL)`;

/** A timestamp as the cursor carries it: whole microseconds since the epoch (keyset.ts). */
const micros = (column: SQL) => sql`((extract(epoch from ${column}) * 1000000)::bigint)::text`;

/** The cursor's microseconds as a timestamptz, exactly (seconds and microseconds apart). */
const fromMicros = (key: string) =>
  sql`(timestamptz 'epoch' + (${key}::bigint / 1000000) * interval '1 second' + (${key}::bigint % 1000000) * interval '1 microsecond')`;

/** Keyset "older than" on (key, id), newest first. */
const olderThan = (key: SQL, id: SQL, after: Position | undefined): SQL =>
  after ? sql`AND (${key}, ${id}) < (${fromMicros(after.key)}, ${after.id}::uuid)` : sql``;

/** Messages of one conversation with their attachments and reactions, newest first. */
const messagesOf = async (tx: Tx, conversationId: string, where: SQL, limit: number) => {
  const found = await rows<{
    id: string;
    sender_id: string | null;
    kind: string;
    body: string | null;
    reply_to_id: string | null;
    effect_key: string | null;
    meetup_id: string | null;
    safety_verdict: string;
    created_at: string;
    cursor_key: string;
    deleted_at: string | null;
    attachments: MessageRow['attachments'];
    reactions: MessageRow['reactions'];
  }>(
    tx,
    sql`
    SELECT m.id::text AS id, m.sender_id::text AS sender_id, m.kind::text AS kind, m.body,
           m.reply_to_id::text AS reply_to_id, m.effect_key, m.meetup_id::text AS meetup_id,
           m.safety_verdict::text AS safety_verdict,
           ${iso(sql`m.created_at`)} AS created_at, ${micros(sql`m.created_at`)} AS cursor_key,
           ${iso(sql`m.deleted_at`)} AS deleted_at,
           coalesce((SELECT json_agg(json_build_object(
                      'id', a.id, 'mediaId', a.media_id, 'ownerId', m.sender_id,
                      'position', a.position) ORDER BY a.position)
                       FROM message_attachments a
                      WHERE a.conversation_id = m.conversation_id AND a.message_id = m.id
                        AND m.sender_id IS NOT NULL),
                    '[]'::json) AS attachments,
           coalesce((SELECT json_agg(json_build_object(
                      'messageId', r.message_id, 'userId', r.user_id, 'emoji', r.emoji,
                      'createdAt', ${iso(sql`r.created_at`)}) ORDER BY r.created_at, r.user_id)
                       FROM message_reactions r
                      WHERE r.conversation_id = m.conversation_id AND r.message_id = m.id),
                    '[]'::json) AS reactions
      FROM messages m
     WHERE m.conversation_id = ${conversationId}::uuid ${where}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT ${limit}`,
  );
  return found.map((r): MessageRow => ({
    id: r.id,
    conversationId,
    senderId: r.sender_id,
    kind: r.kind,
    body: r.body,
    replyToId: r.reply_to_id,
    effectKey: r.effect_key,
    meetupId: r.meetup_id,
    safetyVerdict: r.safety_verdict,
    createdAt: r.created_at,
    cursorKey: r.cursor_key,
    deletedAt: r.deleted_at,
    attachments: r.attachments,
    reactions: r.reactions,
  }));
};

export const postgresChatReader = (database: Database): ChatReader => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);

  return {
    list: (memberId, after, limit) =>
      as(memberId, async (tx) => {
        const sortKey = sql`coalesce(v.last_message_at, 'epoch'::timestamptz)`;
        const found = await rows<{
          conversation_id: string;
          match_id: string | null;
          kind: string;
          state: string;
          other_user_id: string;
          other_nickname: string | null;
          photo: string | null;
          last_message_at: string | null;
          last_message_preview: string | null;
          unread_count: number;
          holds_slot: boolean;
          muted: boolean;
          read_only_reason: string | null;
          sort_key: string;
        }>(
          tx,
          sql`
          SELECT v.conversation_id::text AS conversation_id, v.kind::text AS kind,
                 cv.match_id::text AS match_id,
                 v.state::text AS state, v.other_user_id::text AS other_user_id, v.other_nickname,
                 ${usablePhoto(sql`v.other_main_photo_id`)} AS photo,
                 ${iso(sql`v.last_message_at`)} AS last_message_at, v.last_message_preview,
                 v.unread_count, v.holds_slot,
                 coalesce(v.muted_until > now(), false) AS muted, v.read_only_reason,
                 ${micros(sortKey)} AS sort_key
            FROM v_chat_list v
            JOIN conversations cv ON cv.id = v.conversation_id
           WHERE v.user_id = ${memberId}::uuid
             ${olderThan(sortKey, sql`v.conversation_id`, after)}
           ORDER BY ${sortKey} DESC, v.conversation_id DESC
           LIMIT ${limit}`,
        );
        return found.map((r): ChatRow => ({
          conversationId: r.conversation_id,
          kind: r.kind,
          matchId: r.match_id,
          state: r.state,
          otherUserId: r.other_user_id,
          otherNickname: r.other_nickname,
          otherPhotoMediaId: r.photo,
          lastMessageAt: r.last_message_at,
          lastMessagePreview: r.last_message_preview,
          unreadCount: Number(r.unread_count),
          holdsSlot: r.holds_slot,
          muted: r.muted,
          readOnlyReason: r.read_only_reason,
          sortKey: r.sort_key,
        }));
      }),

    search: (memberId, input) =>
      as(memberId, async (tx) => {
        if (input.conversationId) {
          const [inIt] = await rows<{ ok: boolean }>(
            tx,
            sql`SELECT EXISTS (SELECT 1 FROM conversation_participants
                                WHERE conversation_id = ${input.conversationId}::uuid
                                  AND user_id = ${memberId}::uuid) AS ok`,
          );
          if (!inIt?.ok) return null;
        }
        const scope = input.conversationId ? sql`AND c.id = ${input.conversationId}::uuid` : sql``;
        const found = await rows<{
          conversation_id: string;
          other_user_id: string;
          other_nickname: string | null;
          photo: string | null;
          matched: 'nickname' | 'message';
          message_id: string | null;
          body: string | null;
          message_created_at: string | null;
          sort_key: string;
          sort_id: string;
        }>(
          tx,
          sql`
          WITH mine AS (
            SELECT c.id, c.last_message_at,
                   CASE WHEN c.user_a = ${memberId}::uuid THEN c.user_b ELSE c.user_a END AS other
              FROM conversations c
              JOIN conversation_participants cp
                ON cp.conversation_id = c.id AND cp.user_id = ${memberId}::uuid
             -- P-1145: closed_at IS NULL, not state <> 'closed' (the same rows by the conversations
             -- CHECK): that predicate matches uq_conv_live_pair, which the planner then scans whole
             -- under the member read policy (migration 0334).
             WHERE c.closed_at IS NULL AND cp.hidden_at IS NULL ${scope}
          ), hits AS (
            SELECT m.id AS conversation_id, m.other, 'nickname' AS matched, NULL::uuid AS message_id,
                   NULL::text AS body, NULL::timestamptz AS message_created_at,
                   coalesce(m.last_message_at, 'epoch'::timestamptz) AS sort_key, m.id AS sort_id
              FROM mine m JOIN profiles p ON p.user_id = m.other
             WHERE p.nickname ILIKE ${input.pattern}
            UNION ALL
            SELECT m.id, m.other, 'message', msg.id, msg.body, msg.created_at, msg.created_at, msg.id
              FROM mine m JOIN messages msg ON msg.conversation_id = m.id
             WHERE msg.deleted_at IS NULL AND msg.body ILIKE ${input.pattern}
          )
          SELECT h.conversation_id::text AS conversation_id, h.other::text AS other_user_id,
                 p.nickname AS other_nickname,
                 ${usablePhoto(sql`(SELECT pm.media_id FROM profile_media pm
                                     WHERE pm.user_id = h.other AND pm.is_main LIMIT 1)`)} AS photo,
                 h.matched, h.message_id::text AS message_id, h.body,
                 ${iso(sql`h.message_created_at`)} AS message_created_at,
                 ${micros(sql`h.sort_key`)} AS sort_key, h.sort_id::text AS sort_id
            FROM hits h LEFT JOIN profiles p ON p.user_id = h.other
           WHERE true ${olderThan(sql`h.sort_key`, sql`h.sort_id`, input.after)}
           ORDER BY h.sort_key DESC, h.sort_id DESC
           LIMIT ${input.limit}`,
        );
        return found.map((r): SearchHitRow => ({
          conversationId: r.conversation_id,
          otherUserId: r.other_user_id,
          otherNickname: r.other_nickname,
          otherPhotoMediaId: r.photo,
          matched: r.matched,
          messageId: r.message_id,
          messageBody: r.body,
          messageCreatedAt: r.message_created_at,
          sortKey: r.sort_key,
          sortId: r.sort_id,
        }));
      }),

    other: (memberId, conversationId) =>
      as(memberId, async (tx) => {
        const [row] = await rows<{
          match_id: string | null;
          user_id: string;
          nickname: string | null;
          photo: string | null;
          is_verified: boolean;
        }>(
          tx,
          sql`
          -- P-0837: the profile join applies profiles_read (hidden, a block either way, erased),
          -- as v_chat_list does; verification is shown only with a readable profile.
          SELECT c.match_id::text AS match_id, o.id::text AS user_id, p.nickname,
                 ${usablePhoto(sql`pm.media_id`)} AS photo,
                 coalesce(p.user_id IS NOT NULL AND u.is_verified, false) AS is_verified
            FROM conversation_participants cp
            JOIN conversations c ON c.id = cp.conversation_id
            CROSS JOIN LATERAL (SELECT CASE WHEN c.user_a = cp.user_id THEN c.user_b
                                            ELSE c.user_a END AS id) o
            LEFT JOIN profiles p ON p.user_id = o.id
            LEFT JOIN profile_media pm ON pm.user_id = p.user_id AND pm.is_main
            LEFT JOIN users u ON u.id = o.id
           WHERE cp.conversation_id = ${conversationId}::uuid AND cp.user_id = ${memberId}::uuid`,
        );
        if (!row) return null;
        return {
          matchId: row.match_id,
          userId: row.user_id,
          nickname: row.nickname,
          mainPhotoMediaId: row.photo,
          isVerified: row.is_verified === true,
        } satisfies OtherMemberRow;
      }),

    participant: (memberId, conversationId) =>
      as(memberId, async (tx) => {
        const [row] = await rows<{
          state: string;
          muted: boolean;
          archived: boolean;
          send_read_receipts: boolean | null;
          read_only_reason: string | null;
          unread_count: number;
          last_read_message_id: string | null;
        }>(
          tx,
          sql`
          -- A conversation hidden for the caller (a block inside its undo window, TRX-004) reads
          -- as closed, as after an unmatch: the member acted on cannot tell the two apart (P-0453).
          SELECT CASE WHEN cp.hidden_at IS NOT NULL THEN 'closed' ELSE c.state::text END AS state,
                 coalesce(cp.muted_until > now(), false) AS muted,
                 cp.archived_at IS NOT NULL AS archived, cp.send_read_receipts,
                 cp.read_only_reason, cp.unread_count,
                 cp.last_read_message_id::text AS last_read_message_id
            FROM conversation_participants cp JOIN conversations c ON c.id = cp.conversation_id
           WHERE cp.conversation_id = ${conversationId}::uuid AND cp.user_id = ${memberId}::uuid`,
        );
        if (!row) return null;
        return {
          conversationId,
          state: row.state,
          muted: row.muted,
          archived: row.archived,
          sendReadReceipts: row.send_read_receipts,
          readOnlyReason: row.read_only_reason,
          unreadCount: Number(row.unread_count),
          lastReadMessageId: row.last_read_message_id,
        } satisfies ParticipantRow;
      }),

    thread: (memberId, conversationId, before, limit) =>
      as(memberId, async (tx) => {
        return messagesOf(
          tx,
          conversationId,
          olderThan(sql`m.created_at`, sql`m.id`, before),
          limit,
        );
      }),

    message: (memberId, conversationId, messageId) =>
      as(memberId, async (tx) => {
        const [row] = await messagesOf(tx, conversationId, sql`AND m.id = ${messageId}::uuid`, 1);
        return row ?? null;
      }),

    media: (memberId, conversationId, after, limit) =>
      as(memberId, async (tx) => {
        const found = await rows<{
          id: string;
          media_id: string;
          owner_id: string;
          position: number;
          message_id: string;
          kind: string;
          created_at: string;
          cursor_key: string;
        }>(
          tx,
          sql`
          SELECT a.id::text AS id, a.media_id::text AS media_id, m.sender_id::text AS owner_id,
                 a.position, a.message_id::text AS message_id, m.kind::text AS kind,
                 ${iso(sql`a.message_created_at`)} AS created_at,
                 ${micros(sql`a.message_created_at`)} AS cursor_key
            FROM message_attachments a
            JOIN messages m ON m.conversation_id = a.conversation_id AND m.id = a.message_id
                           AND m.created_at = a.message_created_at
           WHERE a.conversation_id = ${conversationId}::uuid AND m.deleted_at IS NULL
             AND m.sender_id IS NOT NULL
             ${olderThan(sql`a.message_created_at`, sql`a.id`, after)}
           ORDER BY a.message_created_at DESC, a.id DESC
           LIMIT ${limit}`,
        );
        return found.map((r): MediaRow => ({
          id: r.id,
          mediaId: r.media_id,
          ownerId: r.owner_id,
          position: Number(r.position),
          messageId: r.message_id,
          kind: r.kind,
          createdAt: r.created_at,
          cursorKey: r.cursor_key,
        }));
      }),

    watermark: (memberId, conversationId) =>
      as(memberId, async (tx) => {
        const [row] = await rows<{
          o_user_id: string;
          o_last_read_message_id: string | null;
          o_last_read_at: string | null;
        }>(
          tx,
          sql`SELECT o_user_id::text AS o_user_id,
                     o_last_read_message_id::text AS o_last_read_message_id,
                     ${iso(sql`o_last_read_at`)} AS o_last_read_at
                FROM read_watermark(${conversationId}::uuid)`,
        );
        return row
          ? ({
              userId: row.o_user_id,
              lastReadMessageId: row.o_last_read_message_id,
              lastReadAt: row.o_last_read_at,
            } satisfies WatermarkRow)
          : null;
      }),
  };
};

/** One keyset cursor codec per list: a cursor from one list is refused by another. */
export const chatCodecs = (): ChatCodecs => ({
  list: createCursorCodec({
    list: 'member.conversations',
    sort: 'last_activity:desc',
    kind: 'timestamp',
  }),
  search: createCursorCodec({
    list: 'member.conversations.search',
    sort: 'hit_time:desc',
    kind: 'timestamp',
  }),
  thread: createCursorCodec({ list: 'member.thread', sort: 'created_at:desc', kind: 'timestamp' }),
  media: createCursorCodec({
    list: 'member.thread.media',
    sort: 'created_at:desc',
    kind: 'timestamp',
  }),
});
