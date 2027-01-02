import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import type { RedisClient } from 'bun';
import { sql, type SQL } from 'drizzle-orm';
import { withTimeout } from '../../../platform/realtime';
import type { LiveNumber } from '../../../platform/settings';
import type { LikeRow, LikesFilter, LikesReader, UnreadBadge } from '../application/likes';
import type { LikesKind, LikesSort } from '../domain/likes';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// Likes on PostgreSQL and the tab badge on Redis (MOD-07-API-06, P-0432). Reads run as the member,
// so `profiles_read` RLS leaves out hidden profiles and blocked pairs on top of the checks here.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

/** A PostgreSQL array from a non-empty list (drizzle would spread a JS array into a list). */
const listOf = (values: readonly string[]): SQL =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );
const textArray = (values: readonly string[]): SQL => sql`ARRAY[${listOf(values)}]::text[]`;
const uuidArray = (values: readonly string[]): SQL => sql`ARRAY[${listOf(values)}]::uuid[]`;

/** The other member is shown at all: an active account, not blocked, not restricted from discovery. */
const sendable = (memberId: string, other: SQL): SQL => sql`(
  EXISTS (SELECT 1 FROM users ou WHERE ou.id = ${other} AND ou.status = 'active')
  AND NOT is_blocked_pair(${memberId}::uuid, ${other})
  -- P-1441 (TRX-1216): a paused member is in no one's likes lists until they resume.
  AND NOT EXISTS (SELECT 1 FROM profiles op WHERE op.user_id = ${other} AND op.paused_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM account_restrictions ar
                   WHERE ar.user_id = ${other} AND 'discovery' = ANY(ar.scope)
                     AND ar.lifted_at IS NULL AND ar.starts_at <= now()
                     AND (ar.ends_at IS NULL OR ar.ends_at > now()))
)`;

/** A card's columns for the profile `p` (MOD-04 rule 9: the main photo approved and active). */
const cardColumns = sql`
  p.nickname, date_part('year', age(current_date, p.birth_date))::int AS age,
  (SELECT a.id::text FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
    WHERE pm.user_id = p.user_id AND pm.is_main AND a.status = 'active'
      AND a.moderation_status = 'approved' AND a.deleted_at IS NULL LIMIT 1) AS main_photo`;

const ORDER: Record<LikesSort, SQL> = {
  new: sql`l.created_at DESC, l.from_user_id`,
  // From coarse points only; a member who hides distance sorts last, so the order reveals nothing.
  near: sql`distance_km ASC NULLS LAST, l.created_at DESC, l.from_user_id`,
  // The count orders only. It is shared_spec_keys() (migration 0123, TRX-306) with no match, so
  // consent-gated sets never count here: they are shared only on a match.
  specs: sql`shared DESC, l.created_at DESC, l.from_user_id`,
};

type Row = {
  user_id: string;
  nickname: string;
  age: number;
  main_photo: string | null;
  kind: LikesKind;
  created_at: string;
  reaction_id: string | null;
  total: number;
};

const toRow = (row: Row): LikeRow => ({
  userId: row.user_id,
  nickname: row.nickname,
  age: Number(row.age),
  mainPhotoMediaId: row.main_photo,
  kind: row.kind,
  createdAt: new Date(row.created_at).toISOString(),
  reactionId: row.reaction_id,
});

export const postgresLikesReader = (database: Database): LikesReader => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  return {
    savedFilter: (memberId) =>
      as(memberId, async (tx) => {
        const [row] = await rows<{ sort: LikesSort; kinds: LikesKind[] }>(
          tx,
          sql`SELECT likes_sort AS sort, likes_kinds AS kinds FROM partner_preferences
               WHERE user_id = ${memberId}::uuid`,
        );
        return row ? { sort: row.sort, kinds: row.kinds } : null;
      }),
    received: (memberId, page) =>
      as(memberId, async (tx) => {
        const found = await rows<Row>(
          tx,
          sql`
          SELECT l.from_user_id::text AS user_id, l.kind, l.created_at, r.id::text AS reaction_id,
                 ${cardColumns},
                 CASE WHEN p.show_distance AND p.location IS NOT NULL AND v.location IS NOT NULL
                      THEN ST_Distance(p.location, v.location) END AS distance_km,
                 cardinality(shared_spec_keys(${memberId}::uuid, l.from_user_id)) AS shared,
                 count(*) OVER ()::int AS total
            FROM v_likes_received l
            JOIN profiles p ON p.user_id = l.from_user_id
            LEFT JOIN profiles v ON v.user_id = ${memberId}::uuid
            LEFT JOIN reactions r ON r.actor_id = l.from_user_id AND r.target_id = l.user_id
                                 AND l.kind IN ('like', 'somewhat')
           WHERE l.user_id = ${memberId}::uuid AND l.kind = ANY(${textArray(page.kinds)})
             AND ${sendable(memberId, sql`l.from_user_id`)}
           ORDER BY ${ORDER[page.sort]}
           LIMIT ${page.limit} OFFSET ${page.offset}`,
        );
        return {
          rows: found.map(toRow),
          total: found[0]?.total ?? (await countReceived(tx, memberId, page.kinds)),
        };
      }),
    sent: (memberId, page) =>
      as(memberId, async (tx) => {
        const found = await rows<Row>(
          tx,
          sql`
          SELECT r.target_id::text AS user_id, r.kind::text AS kind, r.created_at,
                 NULL::text AS reaction_id, ${cardColumns}, count(*) OVER ()::int AS total
            FROM reactions r JOIN profiles p ON p.user_id = r.target_id
           WHERE r.actor_id = ${memberId}::uuid AND r.kind IN ('like', 'somewhat')
             AND r.undone_at IS NULL AND ${sendable(memberId, sql`r.target_id`)}
           ORDER BY r.created_at DESC, r.target_id
           LIMIT ${page.limit} OFFSET ${page.offset}`,
        );
        return { rows: found.map(toRow), total: found[0]?.total ?? 0 };
      }),
    markSeen: (memberId, reactionIds) =>
      as(memberId, async (tx) => {
        // reactions has no UPDATE policy for members: migration 0068's definer function writes the
        // one column, on the member's own received reactions only.
        await tx.execute(sql`SELECT mark_likes_seen(${uuidArray(reactionIds)})`);
      }),
    summary: (memberId) =>
      as(memberId, async (tx) => {
        const found = await rows<{ kind: LikesKind; n: number; unseen: number }>(
          tx,
          sql`
          SELECT l.kind, count(*)::int AS n,
                 count(*) FILTER (WHERE l.seen_by_target_at IS NULL)::int AS unseen
            FROM v_likes_received l JOIN profiles p ON p.user_id = l.from_user_id
           WHERE l.user_id = ${memberId}::uuid AND ${sendable(memberId, sql`l.from_user_id`)}
           GROUP BY l.kind`,
        );
        const counts = { like: 0, somewhat: 0, direct: 0 };
        let unseen = 0;
        for (const row of found) {
          counts[row.kind] = row.n;
          unseen += row.unseen;
        }
        return { new_likes: unseen, counts };
      }),
    saveFilter: (memberId, filter: LikesFilter) =>
      as(memberId, async (tx) => {
        await tx.execute(sql`
          INSERT INTO partner_preferences (user_id, likes_sort, likes_kinds)
          VALUES (${memberId}::uuid, ${filter.sort}, ${textArray(filter.kinds)})
          ON CONFLICT (user_id) DO UPDATE
            SET likes_sort = EXCLUDED.likes_sort, likes_kinds = EXCLUDED.likes_kinds`);
      }),
  };
};

/** A page past the end has no rows to carry the total: count it alone. */
const countReceived = async (tx: Tx, memberId: string, kinds: readonly string[]) => {
  const [row] = await rows<{ n: number }>(
    tx,
    sql`
    SELECT count(*)::int AS n FROM v_likes_received l JOIN profiles p ON p.user_id = l.from_user_id
     WHERE l.user_id = ${memberId}::uuid AND l.kind = ANY(${textArray(kinds)})
       AND ${sendable(memberId, sql`l.from_user_id`)}`,
  );
  return row?.n ?? 0;
};

/** `badge:{user_id}` [DD §14]: the cached tab counts, rebuilt on the next read. */
export const unreadBadgeKey = (memberId: string) => `badge:${memberId}`;

/** P-1022 (TRX-798): the delete has the live `vendors.redis.command_timeout_ms`. */
export const redisUnreadBadge = (
  redis: Pick<RedisClient, 'del'>,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
): UnreadBadge => ({
  async clear(memberId) {
    await withTimeout(redis.del(unreadBadgeKey(memberId)), timeoutMs, 'badge clear');
  },
});
