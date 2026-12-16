import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type {
  AudienceMember,
  GroupsManageStore,
  ManageOutcome,
  ManageRefusal,
} from '../application/groups-manage';
import type { GroupMessageRow } from '../application/groups-messages';
import { iso, pgError } from './groups-store';

// The owner and admin controls on PostgreSQL (MOD-12-API-08, P-0580; TRX-365): each through its
// 0175 definer in the member's transaction; the card lookup and the group's status read under row
// security.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

const REFUSALS: readonly string[] = [
  'not found',
  'group role required',
  'stale',
  'illegal state',
  'paused by staff',
  'too many rules',
  'pin limit',
];

/** A refusal of 0175 (or the name's contact CHECK), by its message or constraint. */
const refusalOf = (error: unknown): ManageRefusal | null => {
  const pg = pgError(error);
  if (pg?.constraint === 'ck_groups_name_contact') return 'name contact';
  return pg?.message && REFUSALS.includes(pg.message) ? (pg.message as ManageRefusal) : null;
};

const attempt = async <T>(tx: Tx, run: (sp: Tx) => Promise<T>): Promise<ManageOutcome<T>> => {
  try {
    return { ok: true, value: await tx.transaction((sp) => run(sp as Tx)) };
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal) return { ok: false, refusal };
    throw error;
  }
};

interface PinnedRaw {
  id: string;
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

export const postgresGroupsManageStore = (database: Database): GroupsManageStore => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  return {
    update: (ownerId, groupId, expected, changes) =>
      as(ownerId, (tx) =>
        attempt(tx, async (sp) => {
          const [row] = await rows<{ version: string }>(
            sp,
            sql`SELECT update_group(${ownerId}::uuid, ${groupId}::uuid, ${expected},
                                    ${JSON.stringify(changes)}::text::jsonb) AS version`,
          );
          return row!.version;
        }),
      ),
    remove: (ownerId, groupId) =>
      as(ownerId, (tx) =>
        attempt(tx, async (sp) => {
          const [row] = await rows<{ deleted: boolean }>(
            sp,
            sql`SELECT delete_group(${ownerId}::uuid, ${groupId}::uuid) AS deleted`,
          );
          return row!.deleted;
        }),
      ),
    setRole: (ownerId, groupId, userId, role) =>
      as(ownerId, (tx) =>
        attempt(tx, async (sp) => {
          await sp.execute(
            sql`SELECT set_group_member_role(${ownerId}::uuid, ${groupId}::uuid, ${userId}::uuid,
                                             ${role}::group_role_t)`,
          );
          return null;
        }),
      ),
    transfer: (ownerId, groupId, userId) =>
      as(ownerId, (tx) =>
        attempt(tx, async (sp) => {
          await sp.execute(
            sql`SELECT transfer_group(${ownerId}::uuid, ${groupId}::uuid, ${userId}::uuid)`,
          );
          return null;
        }),
      ),
    pin: (actorId, groupId, messageId, pinned) =>
      as(actorId, (tx) =>
        attempt(tx, async (sp) => {
          const [row] = await rows<{ changed: boolean }>(
            sp,
            sql`SELECT set_group_message_pinned(${actorId}::uuid, ${groupId}::uuid,
                                                ${messageId}::uuid, ${pinned}) AS changed`,
          );
          return row!.changed;
        }),
      ),
    cardOf: (actorId, groupId, meetupId) =>
      as(actorId, async (tx) => {
        const [row] = await rows<{ id: string }>(
          tx,
          sql`SELECT m.id::text AS id FROM group_messages m
               WHERE m.group_id = ${groupId}::uuid AND m.meetup_id = ${meetupId}::uuid
                 AND m.kind = 'system' AND m.deleted_at IS NULL
               ORDER BY m.created_at, m.id LIMIT 1`,
        );
        return row?.id ?? null;
      }),
    pinned: (memberId, groupId) =>
      as(memberId, (tx) =>
        attempt(tx, async (sp) =>
          (
            await rows<PinnedRaw>(
              sp,
              sql`SELECT l.id::text AS id, l.sender_id::text AS sender_id, l.sender_nickname,
                         l.kind, l.body, l.reply_to_id::text AS reply_to_id,
                         l.meetup_id::text AS meetup_id, l.is_pinned, l.reactions,
                         ${iso(sql`l.created_at`)} AS created_at,
                         ${iso(sql`l.deleted_at`)} AS deleted_at,
                         ((extract(epoch FROM l.created_at) * 1000000)::bigint)::text AS sort_key
                    FROM list_group_pinned(${memberId}::uuid, ${groupId}::uuid) l`,
            )
          ).map((raw): GroupMessageRow => ({
            id: raw.id,
            groupId,
            senderId: raw.sender_id,
            senderNickname: raw.sender_nickname,
            kind: raw.kind,
            body: raw.body,
            replyToId: raw.reply_to_id,
            meetupId: raw.meetup_id,
            isPinned: raw.is_pinned,
            reactions: (typeof raw.reactions === 'string'
              ? JSON.parse(raw.reactions)
              : raw.reactions) as GroupMessageRow['reactions'],
            createdAt: raw.created_at,
            deletedAt: raw.deleted_at,
            sortKey: raw.sort_key,
          })),
        ),
      ),
    audience: (actorId, groupId) =>
      as(actorId, async (tx) =>
        (
          await rows<{
            user_id: string;
            status: string;
            role: string;
            muted: boolean;
            unread_count: number;
            last_read_at: string | null;
            joined_at: string | null;
            requested_at: string | null;
          }>(
            tx,
            sql`SELECT a.user_id::text AS user_id, a.status, a.role, a.muted, a.unread_count,
                       ${iso(sql`a.last_read_at`)} AS last_read_at,
                       ${iso(sql`a.joined_at`)} AS joined_at,
                       ${iso(sql`a.requested_at`)} AS requested_at
                  FROM group_update_audience(${actorId}::uuid, ${groupId}::uuid) a`,
          )
        ).map((row): AudienceMember => ({
          userId: row.user_id,
          membership: {
            status: row.status,
            role: row.role,
            muted: row.muted,
            unreadCount: row.unread_count,
            lastReadAt: row.last_read_at,
            joinedAt: row.joined_at,
            requestedAt: row.requested_at,
          },
        })),
      ),
    status: (actorId, groupId) =>
      as(actorId, async (tx) => {
        const [row] = await rows<{ status: string }>(
          tx,
          sql`SELECT g.status::text AS status FROM groups g WHERE g.id = ${groupId}::uuid`,
        );
        return row?.status ?? null;
      }),
  };
};
