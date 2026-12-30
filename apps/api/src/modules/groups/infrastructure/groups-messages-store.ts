import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { createCursorCodec } from '../../../platform/pagination';
import type {
  GroupMessageRow,
  GroupReaction,
  GroupsMessagesStore,
  MessagesOutcome,
  MessagesRefusal,
  PostContext,
} from '../application/groups-messages';
import { iso, own, pgError } from './groups-store';

// The group message paths on PostgreSQL (MOD-12-API-06, P-0561; TRX-345). Every write and the list
// go through 0158's definers in the member's transaction, the audience of a frame too (it follows
// the sender's blocks, not the actor's); the single-message read and the post context read under
// row security (0135: a blocked pair's rows are hidden, rule 19).

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

const REFUSALS: readonly MessagesRefusal[] = [
  'not found',
  'group role required',
  'client id reused',
  'group paused',
  'restricted',
  'body length',
  'message not in group',
  'reactions unavailable',
  'emoji not allowed',
];

/** A refusal raised by 0158 (or 0158's room check), by its message; null for anything else. */
const refusalOf = (error: unknown): MessagesRefusal | null => {
  const pg = pgError(error);
  return pg?.message && (REFUSALS as readonly string[]).includes(pg.message)
    ? (pg.message as MessagesRefusal)
    : null;
};

/** Runs one definer call in a savepoint: a refusal is an outcome, anything else is thrown. */
const attempt = async <T>(tx: Tx, run: (sp: Tx) => Promise<T>): Promise<MessagesOutcome<T>> => {
  try {
    return { ok: true, value: await tx.transaction((sp) => run(sp as Tx)) };
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal) return { ok: false, refusal };
    throw error;
  }
};

const reactionsOf = (value: unknown): GroupReaction[] => {
  const list = (typeof value === 'string' ? JSON.parse(value) : value) as GroupReaction[] | null;
  return (list ?? []).map((r) => ({ emoji: r.emoji, count: r.count, mine: r.mine }));
};

interface MessageRaw {
  id: string;
  group_id: string;
  sender_id: string | null;
  sender_nickname: string | null;
  kind: string;
  body: string | null;
  reply_to_id: string | null;
  meetup_id: string | null;
  is_pinned: boolean;
  reactions: unknown;
  created_at: string;
  deleted_at: string | null;
  sort_key: string;
}

const messageRow = (raw: MessageRaw): GroupMessageRow => ({
  id: raw.id,
  groupId: raw.group_id,
  senderId: raw.sender_id,
  senderNickname: raw.sender_nickname,
  kind: raw.kind,
  body: raw.body,
  replyToId: raw.reply_to_id,
  meetupId: raw.meetup_id,
  isPinned: raw.is_pinned,
  reactions: reactionsOf(raw.reactions),
  createdAt: raw.created_at,
  deletedAt: raw.deleted_at,
  sortKey: raw.sort_key,
});

/** `created_at` as a timestamp keyset key: microseconds since the epoch, exact. */
const micros = (column: SQL) => sql`(extract(epoch FROM ${column}) * 1000000)::bigint::text`;

/** The cursor of the message list: newest first by (created_at, id). */
export const groupMessagesCodec = () =>
  createCursorCodec({ list: 'member.groups.messages', sort: 'created_at:desc', kind: 'timestamp' });

/**
 * The post context in the member's transaction, under row security: the group's post rule and the
 * member's active role, else null. The send reads it, and so does a group meet-up's create before
 * its card (P-1306, through `GroupCardWrites.postContext`).
 */
export const postContextIn = async (
  tx: Tx,
  memberId: string,
  groupId: string,
): Promise<PostContext | null> => {
  const [row] = await rows<{ post_rule: string; role: string }>(
    tx,
    sql`SELECT g.post_rule::text AS post_rule, gm.role::text AS role
          FROM groups g
          JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = ${memberId}::uuid
                               AND gm.status = 'active'
         WHERE g.id = ${groupId}::uuid`,
  );
  return row ? { postRule: row.post_rule, role: row.role } : null;
};

export const postgresGroupsMessagesStore = (database: Database): GroupsMessagesStore => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  return {
    context: (memberId, groupId) => as(memberId, (tx) => postContextIn(tx, memberId, groupId)),
    send: (memberId, groupId, input) =>
      as(memberId, (tx) =>
        attempt(tx, async (sp) => {
          const [row] = await rows<{ message_id: string; created_at: string; replayed: boolean }>(
            sp,
            sql`SELECT s.message_id::text AS message_id, ${iso(sql`s.created_at`)} AS created_at,
                       s.replayed
                  FROM send_group_message(${memberId}::uuid, ${groupId}::uuid,
                                          ${input.clientMsgId}::uuid, ${input.body},
                                          ${input.replyToId}::uuid,
                                          ${`{${input.safetyFlags.join(',')}}`}::text[]) s`,
          );
          return {
            messageId: row!.message_id,
            createdAt: row!.created_at,
            replayed: row!.replayed,
          };
        }),
      ),
    message: (memberId, groupId, messageId) =>
      as(memberId, async (tx) => {
        // Row security: an active member's group, not deleted, not a blocked pair's (0135).
        const [row] = await rows<MessageRaw>(
          tx,
          sql`SELECT m.id::text AS id, m.group_id::text AS group_id, m.sender_id::text AS sender_id,
                     p.nickname AS sender_nickname, m.kind::text AS kind, m.body,
                     m.reply_to_id::text AS reply_to_id, m.meetup_id::text AS meetup_id,
                     m.is_pinned, ${iso(sql`m.created_at`)} AS created_at,
                     ${iso(sql`m.deleted_at`)} AS deleted_at, ${micros(sql`m.created_at`)} AS sort_key,
                     (SELECT coalesce(jsonb_agg(jsonb_build_object('emoji', s.emoji, 'count', s.n,
                                                                   'mine', s.mine)
                                                ORDER BY s.n DESC, s.emoji), '[]'::jsonb)
                        FROM (SELECT r.emoji, count(*)::int AS n,
                                     bool_or(r.user_id = ${memberId}::uuid) AS mine
                                FROM group_message_reactions r
                               WHERE r.group_id = m.group_id AND r.message_id = m.id
                               GROUP BY r.emoji) s) AS reactions
                FROM group_messages m LEFT JOIN profiles p ON p.user_id = m.sender_id
               WHERE m.group_id = ${groupId}::uuid AND m.id = ${messageId}::uuid`,
        );
        return row ? messageRow(row) : null;
      }),
    list: (memberId, groupId, before, limit) =>
      as(memberId, (tx) =>
        attempt(tx, async (sp) =>
          (
            await rows<MessageRaw>(
              sp,
              sql`SELECT l.id::text AS id, ${groupId}::text AS group_id,
                         l.sender_id::text AS sender_id, l.sender_nickname, l.kind, l.body,
                         l.reply_to_id::text AS reply_to_id, l.meetup_id::text AS meetup_id,
                         l.is_pinned, l.reactions, ${iso(sql`l.created_at`)} AS created_at,
                         ${iso(sql`l.deleted_at`)} AS deleted_at,
                         ${micros(sql`l.created_at`)} AS sort_key
                    FROM list_group_messages(${memberId}::uuid, ${groupId}::uuid,
                                             'epoch'::timestamptz
                                               + ${before?.key ?? null}::bigint * interval '1 microsecond',
                                             ${before?.id ?? null}::uuid, ${limit}) l`,
            )
          ).map(messageRow),
        ),
      ),
    remove: (memberId, groupId, messageId) =>
      as(memberId, (tx) =>
        attempt(tx, async (sp) => {
          const [row] = await rows<{ deleted: boolean; deleted_at: string }>(
            sp,
            sql`SELECT d.deleted, ${iso(sql`d.deleted_at`)} AS deleted_at
                  FROM delete_group_message(${memberId}::uuid, ${groupId}::uuid,
                                            ${messageId}::uuid) d`,
          );
          return { deleted: row!.deleted, deletedAt: row!.deleted_at };
        }),
      ),
    read: (memberId, groupId, messageId) =>
      as(memberId, (tx) =>
        attempt(tx, async (sp) => {
          await sp.execute(
            sql`SELECT 1 FROM mark_group_read(${memberId}::uuid, ${groupId}::uuid, ${messageId}::uuid)`,
          );
          return own(sp, memberId, groupId);
        }),
      ),
    react: (memberId, groupId, messageId, emoji) =>
      as(memberId, (tx) =>
        attempt(tx, async (sp) => {
          const [row] = await rows<{ r: unknown }>(
            sp,
            sql`SELECT set_group_reaction(${memberId}::uuid, ${groupId}::uuid, ${messageId}::uuid,
                                          ${emoji}) AS r`,
          );
          return reactionsOf(row!.r);
        }),
      ),
    unreact: (memberId, groupId, messageId) =>
      as(memberId, (tx) =>
        attempt(tx, async (sp) => {
          const [row] = await rows<{ r: unknown }>(
            sp,
            sql`SELECT remove_group_reaction(${memberId}::uuid, ${groupId}::uuid,
                                             ${messageId}::uuid) AS r`,
          );
          return reactionsOf(row!.r);
        }),
      ),
    postSystem: (actorId, groupId, meetupId, pinned) =>
      as(actorId, (tx) =>
        attempt(tx, async (sp) => {
          const [row] = await rows<{ message_id: string; created_at: string; replayed: boolean }>(
            sp,
            sql`SELECT p.message_id::text AS message_id, ${iso(sql`p.created_at`)} AS created_at,
                       p.replayed
                  FROM post_group_system_message(${actorId}::uuid, ${groupId}::uuid,
                                                 ${meetupId}::uuid, ${pinned}) p`,
          );
          return {
            messageId: row!.message_id,
            createdAt: row!.created_at,
            replayed: row!.replayed,
          };
        }),
      ),
    audience: (memberId, groupId, messageId) =>
      as(memberId, async (tx) =>
        (
          await rows<{ user_id: string }>(
            tx,
            sql`SELECT a.user_id::text AS user_id
                  FROM group_message_audience(${memberId}::uuid, ${groupId}::uuid, ${messageId}::uuid) a`,
          )
        ).map((row) => row.user_id),
      ),
    reactionFrames: (memberId, groupId, messageId) =>
      as(memberId, async (tx) =>
        (
          await rows<{ recipient: string; reactions: { emoji: string; count: number }[] }>(
            tx,
            sql`SELECT f.recipient::text AS recipient, f.reactions
                  FROM group_reaction_frames(${memberId}::uuid, ${groupId}::uuid, ${messageId}::uuid) f`,
          )
        ).map((row) => ({
          recipient: row.recipient,
          reactions: row.reactions.map((r) => ({ emoji: String(r.emoji), count: Number(r.count) })),
        })),
      ),
  };
};
