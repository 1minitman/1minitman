import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { createCursorCodec } from '../../../platform/pagination';
import type { GroupsCodecs } from '../application/groups';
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

const iso = (column: SQL) =>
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
