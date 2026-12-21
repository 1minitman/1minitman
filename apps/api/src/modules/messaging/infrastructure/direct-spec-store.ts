import {
  acceptDmRequest,
  declineDmRequest,
  sendDirectSpec,
  withMemberTx,
  type Database,
} from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { createCursorCodec, type CursorCodec } from '../../../platform/pagination';
import type { DirectSpecStore, InboxRow } from '../application/direct-spec-ports';
import { RECENT_ANSWER_DAYS } from '../domain/spam-score';

// Direct Specs and DM requests on PostgreSQL (MOD-08-API-08, P-0452). Every call runs in the
// member's transaction: 0071's `dm_requests_member_read` shows only the member's own requests and
// `profiles_read` only senders the member may see (a hidden or blocked sender's request is not
// listed). The writes are migration 0089's functions.

type Row = Record<string, unknown>;

/** A timestamp as whole microseconds since the epoch (the cursor's key; chat-store does the same). */
const micros = (column: SQL) => sql`((extract(epoch from ${column}) * 1000000)::bigint)::text`;
/** The cursor's microseconds as a timestamptz, exactly (seconds and microseconds apart). */
const fromMicros = (key: string) =>
  sql`(timestamptz 'epoch' + (${key}::bigint / 1000000) * interval '1 second' + (${key}::bigint % 1000000) * interval '1 microsecond')`;

export const postgresDirectSpecStore = (database: Database): DirectSpecStore => ({
  send: (memberId, input) => withMemberTx(database, memberId, (tx) => sendDirectSpec(tx, input)),

  inbox: (memberId, list, after, limit) =>
    withMemberTx(database, memberId, async (tx) => {
      // Newest first on (created_at, id); the cursor carries created_at to the microsecond.
      const position = after
        ? sql`AND (d.created_at, d.id) < (${fromMicros(after.key)}, ${after.id}::uuid)`
        : sql``;
      const rows = await tx.execute<Row>(sql`
        SELECT d.id::text AS id, d.conversation_id::text AS conversation_id, d.kind::text AS kind,
               d.status::text AS status, d.note, d.replied_prompt_answer_id::text AS prompt_answer_id,
               d.is_cross_border, d.created_at, d.expires_at, ${micros(sql`d.created_at`)} AS cursor_key,
               d.sender_id::text AS sender_id, p.nickname,
               date_part('year', age(current_date, p.birth_date))::int AS age, u.is_verified,
               (SELECT a.id::text FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
                 WHERE pm.user_id = d.sender_id AND pm.is_main AND a.status = 'active'
                   AND a.moderation_status = 'approved' AND a.deleted_at IS NULL
                 LIMIT 1) AS main_photo
          FROM dm_requests d
          JOIN profiles p ON p.user_id = d.sender_id
          JOIN users u ON u.id = d.sender_id
         WHERE d.recipient_id = ${memberId}::uuid AND d.status = ${list}::dm_status_t
           AND d.expires_at > now() ${position}
         ORDER BY d.created_at DESC, d.id DESC
         LIMIT ${limit}`);
      return rows.map((row): InboxRow => ({
        id: String(row.id),
        conversationId: String(row.conversation_id),
        kind: row.kind as InboxRow['kind'],
        status: row.status as InboxRow['status'],
        note: String(row.note),
        promptAnswerId: row.prompt_answer_id === null ? null : String(row.prompt_answer_id),
        isCrossBorder: row.is_cross_border === true,
        createdAt: new Date(row.created_at as string),
        expiresAt: new Date(row.expires_at as string),
        cursorKey: String(row.cursor_key),
        sender: {
          userId: String(row.sender_id),
          nickname: String(row.nickname),
          age: Number(row.age),
          isVerified: row.is_verified === true,
          mainPhotoMediaId: row.main_photo === null ? null : String(row.main_photo),
        },
      }));
    }),

  answerContext: (memberId, requestId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ sender_id: string; conversation_id: string }>(sql`
        SELECT sender_id::text AS sender_id, conversation_id::text AS conversation_id
          FROM dm_requests WHERE id = ${requestId}::uuid AND recipient_id = ${memberId}::uuid`);
      return row ? { senderId: row.sender_id, conversationId: row.conversation_id } : null;
    }),

  accept: (memberId, requestId, slotLimit) =>
    withMemberTx(database, memberId, (tx) =>
      acceptDmRequest(tx, { requestId, memberId, slotLimit }),
    ),

  decline: (memberId, requestId) =>
    withMemberTx(database, memberId, (tx) => declineDmRequest(tx, { requestId, memberId })),

  openedToday: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM conversation_participants
         WHERE user_id = ${memberId}::uuid
           AND slot_acquired_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
      return Number(row?.n ?? 0);
    }),

  // P-0782: the sender's own rows only (dm_requests_member_read); Direct Specs, not group DMs.
  spamSignals: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<Row>(sql`
        SELECT extract(epoch FROM now() - u.created_at)::float8 / 3600 AS age_hours,
               count(d.id) FILTER (WHERE d.created_at > now() - interval '1 hour')::int AS last_hour,
               count(d.id) FILTER (WHERE d.created_at > now() - interval '1 day')::int AS last_day,
               count(d.id) FILTER (WHERE d.status IN ('accepted', 'declined', 'blocked')
                                     AND d.created_at > now() - make_interval(days => ${RECENT_ANSWER_DAYS}))::int AS answered,
               count(d.id) FILTER (WHERE d.status IN ('declined', 'blocked')
                                     AND d.created_at > now() - make_interval(days => ${RECENT_ANSWER_DAYS}))::int AS declined
          FROM users u
          LEFT JOIN dm_requests d ON d.sender_id = u.id AND d.kind = 'direct_spec'
                                 AND d.created_at > now() - make_interval(days => ${RECENT_ANSWER_DAYS})
         WHERE u.id = ${memberId}::uuid
         GROUP BY u.created_at`);
      return {
        accountAgeHours: Number(row?.age_hours ?? 0),
        sentLastHour: Number(row?.last_hour ?? 0),
        sentLastDay: Number(row?.last_day ?? 0),
        answeredRecent: Number(row?.answered ?? 0),
        declinedRecent: Number(row?.declined ?? 0),
      };
    }),

  config: async (key) => {
    const [row] = await database.db.execute<{ value: unknown }>(
      sql`SELECT value FROM remote_config WHERE key = ${key}`,
    );
    return row?.value;
  },
});

/** The H7 list's cursor: (created_at, id), newest first. */
export const requestsCodec = (): CursorCodec =>
  createCursorCodec({ list: 'member.requests', sort: 'created_at:desc', kind: 'timestamp' });
