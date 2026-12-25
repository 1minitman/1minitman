import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { createCursorCodec } from '../../../platform/pagination';
import type { GroupsCodecs } from '../application/groups';
import type { GroupsWriter } from '../application/groups-create';
import type {
  CandidateRow,
  GroupInviteRow,
  GroupsInvitesCodecs,
  GroupsInvitesStore,
  InviteSendRow,
  InviteSkipReason,
  MemberListRow,
} from '../application/groups-invites';
import type {
  GroupMemberRow,
  GroupsMembershipWriter,
  MembershipRefusal,
  Outcome,
} from '../application/groups-membership';
import type {
  GroupDetailRow,
  GroupListFilter,
  GroupRow,
  GroupsReader,
  MembershipRow,
  Position,
} from '../application/groups-ports';

// The Groups reads on PostgreSQL (MOD-12-API-02, P-0534; TRX-321). Each runs in the member's
// transaction. Each list mode reads one 0001 index (`groups-store.integration.test.ts` proves the
// plans):
//   browse  idx_groups_city     (city_id, member_count DESC)
//   topic   idx_groups_topic    (city_id, topic)
//   search  idx_groups_search   GIN (search_tsv)
//   near    idx_groups_discover GiST (location)
//   mine    idx_group_members_user (user_id) WHERE active
// The lists go through `list_groups()` (0137); the read stays under row security.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

export const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** One cursor codec per mode: a cursor from one mode is refused by another (422). */
export const groupsCodecs = (): GroupsCodecs => ({
  browse: createCursorCodec({
    list: 'member.groups.browse',
    sort: 'member_count:desc',
    kind: 'integer',
  }),
  topic: createCursorCodec({
    list: 'member.groups.topic',
    sort: 'member_count:desc',
    kind: 'integer',
  }),
  search: createCursorCodec({
    list: 'member.groups.search',
    sort: 'member_count:desc',
    kind: 'integer',
  }),
  near: createCursorCodec({ list: 'member.groups.near', sort: 'distance:asc', kind: 'numeric' }),
  mine: createCursorCodec({
    list: 'member.groups.mine',
    sort: 'joined_at:desc',
    kind: 'timestamp',
  }),
});

interface Raw {
  id: string;
  owner_id: string;
  name: string;
  description: string | null;
  topic: string;
  icon_key: string | null;
  join_rule: string;
  post_rule: string;
  status: string;
  member_count: number;
  max_members: number;
  city_id: number | null;
  slug: string | null;
  distance_m: number | null;
  sort_key: string;
  my_status: string | null;
  my_role: string | null;
  my_muted: boolean | null;
  my_unread: number | null;
  my_last_read_at: string | null;
  my_joined_at: string | null;
  my_requested_at: string | null;
}

/** The card's columns; `g` is the group, `gm` the caller's own membership row (or none). */
const CARD = sql`
  g.id::text AS id, g.owner_id::text AS owner_id, g.name, g.description, g.topic, g.icon_key,
  g.join_rule::text AS join_rule, g.post_rule::text AS post_rule, g.status::text AS status,
  g.member_count, g.max_members::int AS max_members, g.city_id, g.slug,
  gm.status::text AS my_status, gm.role::text AS my_role, gm.muted AS my_muted,
  gm.unread_count AS my_unread, ${iso(sql`gm.last_read_at`)} AS my_last_read_at,
  ${iso(sql`gm.joined_at`)} AS my_joined_at, ${iso(sql`gm.requested_at`)} AS my_requested_at`;

const membership = (raw: Raw): MembershipRow | null =>
  raw.my_status
    ? {
        status: raw.my_status,
        role: raw.my_role ?? 'member',
        muted: raw.my_muted ?? false,
        unreadCount: Number(raw.my_unread ?? 0),
        lastReadAt: raw.my_last_read_at,
        joinedAt: raw.my_joined_at,
        requestedAt: raw.my_requested_at,
      }
    : null;

const toRow = (raw: Raw): GroupRow => ({
  id: raw.id,
  ownerId: raw.owner_id,
  name: raw.name,
  description: raw.description,
  topic: raw.topic,
  iconKey: raw.icon_key,
  joinRule: raw.join_rule,
  postRule: raw.post_rule,
  status: raw.status,
  memberCount: Number(raw.member_count),
  maxMembers: Number(raw.max_members),
  cityId: raw.city_id === null ? null : Number(raw.city_id),
  slug: raw.slug,
  distanceM: raw.distance_m === null ? null : Number(raw.distance_m),
  sortKey: raw.sort_key,
  my: membership(raw),
});

/**
 * One list page: `list_groups()` (0137, GAP-MOD12-24), a definer that returns only rows 0135 lets
 * the member read, so each mode can use its 0001 index (row security would keep the GIN and GiST
 * indexes from serving `q` and `near`). The city and location come from the member's own profile
 * inside it; the page size is capped there too.
 */
export const groupsListSql = (
  memberId: string,
  filter: GroupListFilter,
  after: Position | undefined,
  limit: number,
): SQL => sql`
  SELECT id::text AS id, owner_id::text AS owner_id, name, description, topic, icon_key,
         join_rule::text AS join_rule, post_rule::text AS post_rule, status::text AS status,
         member_count, max_members, city_id, slug, distance_m, sort_key,
         my_status::text AS my_status, my_role::text AS my_role, my_muted, my_unread,
         ${iso(sql`my_last_read_at`)} AS my_last_read_at, ${iso(sql`my_joined_at`)} AS my_joined_at,
         ${iso(sql`my_requested_at`)} AS my_requested_at
    FROM list_groups(${memberId}::uuid, ${filter.mode}, ${filter.topic ?? null}, ${filter.q ?? null},
                     ${after?.key ?? null}, ${after?.id ?? null}::uuid, ${limit})`;

export const postgresGroupsReader = (database: Database): GroupsReader => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);

  const list = (
    memberId: string,
    filter: GroupListFilter,
    after: Position | undefined,
    limit: number,
  ): Promise<GroupRow[]> =>
    as(memberId, async (tx) => {
      const raw = await rows<Raw>(tx, groupsListSql(memberId, filter, after, limit));
      return raw.map(toRow);
    });

  const detail = (memberId: string, groupId: string): Promise<GroupDetailRow | null> =>
    as(memberId, async (tx) => {
      const me = sql`${memberId}::uuid`;
      const [raw] = await rows<
        Raw & {
          review_note_key: string | null;
          rename_requested_at: string | null;
          created_at: string;
          updated_at: string;
        }
      >(
        tx,
        sql`SELECT ${CARD}, NULL::float8 AS distance_m, '' AS sort_key, g.review_note_key,
                   ${iso(sql`g.rename_requested_at`)} AS rename_requested_at,
                   ${iso(sql`g.created_at`)} AS created_at, ${iso(sql`g.updated_at`)} AS updated_at
              FROM groups g
              LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = ${me}
             WHERE g.id = ${groupId}::uuid
               AND g.status IN ('pending_review', 'active', 'paused') AND g.deleted_at IS NULL
               AND NOT is_blocked_pair(${me}, g.owner_id)`,
      );
      if (!raw) return null;
      const rules = await rows<{ position: number; text: string }>(
        tx,
        sql`SELECT position::int AS position, text FROM group_rules
             WHERE group_id = ${groupId}::uuid ORDER BY position`,
      );
      return {
        ...toRow(raw),
        rules: rules.map((r) => ({ position: Number(r.position), text: r.text })),
        reviewNoteKey: raw.review_note_key,
        renameRequestedAt: raw.rename_requested_at,
        createdAt: raw.created_at,
        updatedAt: raw.updated_at,
      };
    });

  return { list, detail };
};

/** The create path (MOD-12-API-03, P-0545): `create_group()` (0144) as the member. */
export const postgresGroupsWriter = (database: Database): GroupsWriter => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  return {
    locale: (memberId) =>
      as(memberId, async (tx) => {
        const [row] = await rows<{ locale: string | null }>(
          tx,
          sql`SELECT locale::text AS locale FROM users WHERE id = ${memberId}::uuid`,
        );
        return row?.locale ?? 'en';
      }),
    iconKeys: async () => {
      const [row] = (await database.db.execute(
        sql`SELECT value FROM remote_config WHERE key = 'groups.icon_keys'`,
      )) as unknown as { value: unknown }[];
      const value = row?.value;
      return Array.isArray(value) && value.every((key) => typeof key === 'string')
        ? (value as string[])
        : null;
    },
    create: (memberId, input) =>
      as(memberId, async (tx) => {
        try {
          const [row] = await tx.transaction((sp) =>
            rows<{ id: string }>(
              sp,
              sql`SELECT create_group(${memberId}::uuid, ${input.name}, ${input.description ?? null},
                                      ${input.topic}, ${input.icon_key ?? null},
                                      ${input.join_rule}::group_join_rule_t,
                                      ${input.post_rule}::group_post_rule_t,
                                      ${`{${input.rules.map((r) => `"${r.replace(/["\\]/g, (c) => `\\${c}`)}"`).join(',')}}`}::text[])::text AS id`,
            ),
          );
          return { ok: true as const, groupId: row!.id };
        } catch (error) {
          const pg = pgError(error);
          if (pg?.code === '53400' && pg.message === 'own limit') {
            return { ok: false as const, refusal: 'own_limit' as const };
          }
          if (pg?.code === '23514' && pg.constraint === 'ck_groups_name_contact') {
            return { ok: false as const, refusal: 'name_contact' as const };
          }
          throw error;
        }
      }),
  };
};

/** The PostgreSQL error behind a driver error (the cause chain). */
export const pgError = (
  error: unknown,
): { code?: string; message?: string; constraint?: string } | null => {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const candidate = current as {
      code?: unknown;
      message?: string;
      constraint_name?: string;
      constraint?: string;
      cause?: unknown;
    };
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return {
        code: candidate.code,
        ...(candidate.message !== undefined ? { message: candidate.message } : {}),
        ...((candidate.constraint_name ?? candidate.constraint) !== undefined
          ? { constraint: candidate.constraint_name ?? candidate.constraint }
          : {}),
      };
    }
    current = candidate.cause;
  }
  return null;
};

const REFUSALS: readonly MembershipRefusal[] = [
  'not found',
  'group paused',
  'badge required',
  'invite only',
  'banned',
  'group full',
  'owner cannot leave',
  'group role required',
  'not pending',
];
/** A refusal raised by 0146, by its message; null for anything else (thrown on). */
const refusalOf = (error: unknown): MembershipRefusal | null => {
  const pg = pgError(error);
  return pg?.message && (REFUSALS as readonly string[]).includes(pg.message)
    ? (pg.message as MembershipRefusal)
    : null;
};

/** The caller's own membership row, read back after a write. */
export const own = async (tx: Tx, memberId: string, groupId: string): Promise<MembershipRow> => {
  const [row] = await rows<Raw>(
    tx,
    sql`SELECT gm.status::text AS my_status, gm.role::text AS my_role, gm.muted AS my_muted,
               gm.unread_count AS my_unread, ${iso(sql`gm.last_read_at`)} AS my_last_read_at,
               ${iso(sql`gm.joined_at`)} AS my_joined_at, ${iso(sql`gm.requested_at`)} AS my_requested_at
          FROM group_members gm WHERE gm.group_id = ${groupId}::uuid AND gm.user_id = ${memberId}::uuid`,
  );
  return membership(row!)!;
};

/** Runs one definer call in a savepoint: a refusal is an outcome, anything else is thrown. */
const attempt = async <T>(tx: Tx, call: SQL, then: () => Promise<T>): Promise<Outcome<T>> => {
  try {
    await tx.transaction((sp) => sp.execute(call));
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal) return { ok: false, refusal };
    throw error;
  }
  return { ok: true, value: await then() };
};

/** The membership write paths (MOD-12-API-04, P-0547): 0146's definers as the member. */
export const postgresGroupsMembershipWriter = (database: Database): GroupsMembershipWriter => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  // The decided or removed member as the manager sees them. Across a blocked pair the member row is
  // hidden (rule 19), so only the id and the outcome are answered, never a name (a block shields no
  // one from moderation: 0146 decides and removes across it).
  const member = async (
    tx: Tx,
    groupId: string,
    userId: string,
    outcome: string,
  ): Promise<GroupMemberRow> => {
    const [row] = await rows<{
      user_id: string;
      nickname: string | null;
      role: string;
      status: string;
      joined_at: string | null;
      requested_at: string | null;
    }>(
      tx,
      sql`SELECT gm.user_id::text AS user_id, p.nickname, gm.role::text AS role, gm.status::text AS status,
                 ${iso(sql`gm.joined_at`)} AS joined_at, ${iso(sql`gm.requested_at`)} AS requested_at
            FROM group_members gm LEFT JOIN profiles p ON p.user_id = gm.user_id
           WHERE gm.group_id = ${groupId}::uuid AND gm.user_id = ${userId}::uuid`,
    );
    if (!row) {
      return {
        userId,
        nickname: null,
        role: 'member',
        status: outcome,
        joinedAt: null,
        requestedAt: null,
      };
    }
    return {
      userId: row.user_id,
      nickname: row.nickname,
      role: row.role,
      status: row.status,
      joinedAt: row.joined_at,
      requestedAt: row.requested_at,
    };
  };
  return {
    join: (memberId, groupId) =>
      as(memberId, (tx) =>
        attempt(tx, sql`SELECT join_group(${memberId}::uuid, ${groupId}::uuid)`, () =>
          own(tx, memberId, groupId),
        ),
      ),
    leave: (memberId, groupId) =>
      as(memberId, (tx) =>
        attempt(tx, sql`SELECT leave_group(${memberId}::uuid, ${groupId}::uuid)`, () =>
          Promise.resolve(null),
        ),
      ),
    mute: (memberId, groupId, muted) =>
      as(memberId, async (tx) => {
        // 0135: a member updates their own mute only (column grant, own-row policy).
        const changed = await rows<{ ok: number }>(
          tx,
          sql`UPDATE group_members SET muted = ${muted}
               WHERE group_id = ${groupId}::uuid AND user_id = ${memberId}::uuid AND status = 'active'
               RETURNING 1 AS ok`,
        );
        return changed.length === 0 ? null : own(tx, memberId, groupId);
      }),
    decide: (managerId, groupId, userId, approve) =>
      as(managerId, (tx) =>
        attempt(
          tx,
          sql`SELECT decide_join_request(${managerId}::uuid, ${groupId}::uuid, ${userId}::uuid, ${approve})`,
          () => member(tx, groupId, userId, approve ? 'active' : 'removed'),
        ),
      ),
    remove: (managerId, groupId, userId) =>
      as(managerId, (tx) =>
        attempt(
          tx,
          sql`SELECT remove_member(${managerId}::uuid, ${groupId}::uuid, ${userId}::uuid)`,
          () => member(tx, groupId, userId, 'removed'),
        ),
      ),
  };
};

/** The cursor codecs of the invite and member lists (MOD-12-API-05, P-0550). */
export const groupsInvitesCodecs = (): GroupsInvitesCodecs => ({
  mine: createCursorCodec({
    list: 'member.group_invites.mine',
    sort: 'created_at:desc',
    kind: 'timestamp',
  }),
  candidates: createCursorCodec({
    list: 'member.groups.invite_candidates',
    sort: 'nickname:asc',
    kind: 'text',
  }),
  members: createCursorCodec({ list: 'member.groups.members', sort: 'role:asc', kind: 'text' }),
  pending: createCursorCodec({
    list: 'member.groups.members.pending',
    sort: 'requested_at:asc',
    kind: 'text',
  }),
});

interface InviteRaw {
  id: string;
  group_id: string;
  group_name: string;
  inviter_id: string;
  invitee_id: string;
  status: string;
  created_at: string;
  responded_at: string | null;
  expires_at: string;
}

const inviteOf = (raw: InviteRaw): GroupInviteRow => ({
  id: raw.id,
  groupId: raw.group_id,
  groupName: raw.group_name,
  inviterId: raw.inviter_id,
  inviteeId: raw.invitee_id,
  status: raw.status,
  createdAt: raw.created_at,
  respondedAt: raw.responded_at,
  expiresAt: raw.expires_at,
});

const INVITE_COLUMNS = sql`i.id::text AS id, i.group_id::text AS group_id, g.name AS group_name,
  i.inviter_id::text AS inviter_id, i.invitee_id::text AS invitee_id, i.status::text AS status,
  ${iso(sql`i.created_at`)} AS created_at, ${iso(sql`i.responded_at`)} AS responded_at,
  ${iso(sql`i.expires_at`)} AS expires_at`;

/** One invite read back by id after a write (the invitee or inviter reads it under 0135). */
const inviteById = async (tx: Tx, inviteId: string): Promise<GroupInviteRow> => {
  const [row] = await rows<InviteRaw>(
    tx,
    sql`SELECT ${INVITE_COLUMNS} FROM group_invites i JOIN groups g ON g.id = i.group_id
         WHERE i.id = ${inviteId}::uuid`,
  );
  return inviteOf(row!);
};

/** Runs one definer call in a savepoint and returns its rows; a refusal is an outcome. */
const attemptRows = async <T>(tx: Tx, call: SQL): Promise<Outcome<T[]>> => {
  try {
    return { ok: true, value: await tx.transaction((sp) => rows<T>(sp, call)) };
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal) return { ok: false, refusal };
    throw error;
  }
};

/** The invite paths and member reads (MOD-12-API-05, P-0550): 0149's definers as the member. */
export const postgresGroupsInvitesStore = (database: Database): GroupsInvitesStore => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  const uuids = (ids: string[]) => `{${ids.join(',')}}`;
  return {
    send: (memberId, groupId, inviteeIds) =>
      as(memberId, async (tx) => {
        const sent = await attemptRows<{
          user_id: string;
          invite_id: string | null;
          reason: string | null;
        }>(
          tx,
          sql`SELECT user_id::text AS user_id, invite_id::text AS invite_id, reason
                FROM send_group_invites(${memberId}::uuid, ${groupId}::uuid, ${uuids(inviteeIds)}::uuid[])`,
        );
        if (!sent.ok) return sent;
        const out: InviteSendRow[] = [];
        for (const row of sent.value) {
          out.push({
            userId: row.user_id,
            invite: row.invite_id ? await inviteById(tx, row.invite_id) : null,
            // P-1020 (TRX-796): `not_connected` told an inviter that an id is a real account they
            // have no tie with, where an unknown or unreachable id answers `unavailable`; both are
            // `unavailable` now.
            reason: (row.reason === 'not_connected'
              ? 'unavailable'
              : row.reason) as InviteSkipReason | null,
          });
        }
        return { ok: true as const, value: out };
      }),
    accept: (memberId, inviteId) =>
      as(memberId, (tx) =>
        attempt(
          tx,
          sql`SELECT accept_group_invite(${memberId}::uuid, ${inviteId}::uuid)`,
          async () => {
            const invite = await inviteById(tx, inviteId);
            return { invite, membership: await own(tx, memberId, invite.groupId) };
          },
        ),
      ),
    decline: (memberId, inviteId) =>
      as(memberId, (tx) =>
        attempt(tx, sql`SELECT decline_group_invite(${memberId}::uuid, ${inviteId}::uuid)`, () =>
          inviteById(tx, inviteId),
        ),
      ),
    mine: (memberId, after, limit) =>
      as(memberId, async (tx) =>
        (
          await rows<InviteRaw>(
            tx,
            sql`SELECT i.id::text AS id, i.group_id::text AS group_id, i.group_name, i.inviter_id::text AS inviter_id,
                       i.invitee_id::text AS invitee_id, i.status::text AS status,
                       ${iso(sql`i.created_at`)} AS created_at, ${iso(sql`i.responded_at`)} AS responded_at,
                       ${iso(sql`i.expires_at`)} AS expires_at
                  FROM list_my_group_invites(${memberId}::uuid,
                                             'epoch'::timestamptz
                                               + ${after?.key ?? null}::bigint * interval '1 microsecond',
                                             ${after?.id ?? null}::uuid, ${limit}) i`,
          )
        ).map(inviteOf),
      ),
    candidates: (memberId, q, after, limit) =>
      as(memberId, async (tx) =>
        (
          await rows<{ user_id: string; nickname: string | null; sort_key: string }>(
            tx,
            sql`SELECT user_id::text AS user_id, nickname, sort_key
                  FROM list_invite_candidates(${memberId}::uuid, ${q ?? null}::text, ${after?.key ?? null}::text,
                                              ${after?.id ?? null}::uuid, ${limit})`,
          )
        ).map((row): CandidateRow => ({
          userId: row.user_id,
          nickname: row.nickname,
          sortKey: row.sort_key,
        })),
      ),
    members: (memberId, groupId, status, after, limit) =>
      as(memberId, async (tx) => {
        const [rank, at] = after ? after.key.split('|') : [null, null];
        const listed = await attemptRows<{
          user_id: string;
          nickname: string | null;
          role: string;
          status: string;
          joined_at: string | null;
          requested_at: string | null;
          sort_key: string;
        }>(
          tx,
          sql`SELECT m.user_id::text AS user_id, m.nickname, m.role::text AS role, m.status::text AS status,
                     ${iso(sql`m.joined_at`)} AS joined_at, ${iso(sql`m.requested_at`)} AS requested_at,
                     m.sort_rank::text || '|' || ${iso(sql`m.sort_at`)} AS sort_key
                FROM list_group_members(${memberId}::uuid, ${groupId}::uuid,
                                        ${status}::group_member_status_t, ${rank}::int,
                                        ${at}::timestamptz, ${after?.id ?? null}::uuid, ${limit}) m`,
        );
        if (!listed.ok) return listed;
        return {
          ok: true as const,
          value: listed.value.map((row): MemberListRow => ({
            userId: row.user_id,
            nickname: row.nickname,
            role: row.role,
            status: row.status,
            joinedAt: row.joined_at,
            requestedAt: row.requested_at,
            sortKey: row.sort_key,
          })),
        };
      }),
  };
};
