import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type {
  HiddenProfiles,
  SpecProfileReader,
  SpecProfileRow,
} from '../application/spec-profile';
import { visibleToViewer } from './visibility';

// The spec profile's reads and the hide list on PostgreSQL (MOD-07-API-05, P-0431). Every read
// runs as the viewer, so `profiles_read` RLS applies on top of `visibleToViewer`.

const rows = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as T[];

export const postgresSpecProfileReader = (database: Database): SpecProfileReader => {
  const as = <T>(viewerId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, viewerId, run);
  return {
    role: (viewerId) =>
      as(viewerId, async (tx) => {
        const [row] = await rows<{ role: string }>(
          tx,
          sql`SELECT role::text AS role FROM users WHERE id = ${viewerId}::uuid`,
        );
        return row?.role ?? null;
      }),
    profile: (viewerId, targetId) =>
      as(viewerId, async (tx) => {
        const [row] = await rows<{
          nickname: string;
          age: number;
          is_verified: boolean;
          intention: string | null;
          bio: string | null;
          incognito: boolean;
          liked: boolean;
          distance_km: number | null;
        }>(
          tx,
          sql`
          SELECT p.nickname, date_part('year', age(current_date, p.birth_date))::int AS age,
                 u.is_verified, p.intention::text AS intention, p.bio, p.incognito,
                 (EXISTS (SELECT 1 FROM reactions r
                           WHERE r.actor_id = p.user_id AND r.target_id = ${viewerId}::uuid
                             AND r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL)
                  OR EXISTS (SELECT 1 FROM matches m
                              WHERE m.user_a = LEAST(p.user_id, ${viewerId}::uuid)
                                AND m.user_b = GREATEST(p.user_id, ${viewerId}::uuid)
                                AND m.status = 'active')) AS liked,
                 CASE WHEN p.show_distance AND p.location IS NOT NULL AND v.location IS NOT NULL
                      THEN ST_Distance(p.location, v.location) / 1000 END AS distance_km
            FROM profiles p
            JOIN users u ON u.id = p.user_id
            LEFT JOIN profiles v ON v.user_id = ${viewerId}::uuid
           WHERE p.user_id = ${targetId}::uuid AND ${visibleToViewer(viewerId, 'p')}`,
        );
        if (!row) return null;
        return {
          userId: targetId,
          nickname: row.nickname,
          age: Number(row.age),
          isVerified: row.is_verified,
          intention: row.intention,
          bio: row.bio,
          incognito: row.incognito,
          likedViewerOrMatched: row.liked,
          distanceKm: row.distance_km === null ? null : Number(row.distance_km),
        } satisfies SpecProfileRow;
      }),
    photoIds: (viewerId, targetId) =>
      // Approved and active photos only (MOD-04 rule 9), the main photo first.
      as(viewerId, async (tx) =>
        (
          await rows<{ id: string }>(
            tx,
            sql`
            SELECT a.id::text AS id FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
             WHERE pm.user_id = ${targetId}::uuid AND pm.kind = 'photo' AND a.status = 'active'
               AND a.moderation_status = 'approved' AND a.deleted_at IS NULL
             ORDER BY pm.is_main DESC, pm.position, a.id`,
          )
        ).map((row) => row.id),
      ),
    interests: (viewerId, targetId) =>
      as(viewerId, async (tx) =>
        (
          await rows<{ slug: string }>(
            tx,
            sql`
            SELECT t.slug FROM profile_vibes pv JOIN vibe_tags t ON t.id = pv.vibe_tag_id
             WHERE pv.user_id = ${targetId}::uuid AND t.is_active
             ORDER BY pv.position, t.slug`,
          )
        ).map((row) => row.slug),
      ),
    sharedSpecKeys: (viewerId, targetId) =>
      as(viewerId, async (tx) =>
        (
          await rows<{ key: string }>(
            tx,
            sql`
            SELECT mine.set_key || ':' || o.key AS key
              FROM profile_answers mine
              JOIN profile_answers theirs ON theirs.option_id = mine.option_id
              JOIN options o ON o.id = mine.option_id
             WHERE mine.user_id = ${viewerId}::uuid AND theirs.user_id = ${targetId}::uuid
               AND NOT o.is_prefer_not_to_say
             ORDER BY mine.set_key, o.sort, o.key`,
          )
        ).map((row) => row.key),
      ),
    config: async (key) => {
      const [row] = await database.db.execute<{ value: unknown }>(
        sql`SELECT value FROM remote_config WHERE key = ${key}`,
      );
      return row?.value;
    },
  };
};

export const postgresHiddenProfiles = (database: Database): HiddenProfiles => ({
  hide: (viewerId, targetId) =>
    withMemberTx(database, viewerId, async (tx) => {
      const [ok] = await rows<{ ok: boolean }>(
        tx,
        sql`
        SELECT ${targetId}::uuid <> ${viewerId}::uuid
               AND EXISTS (SELECT 1 FROM users WHERE id = ${targetId}::uuid)
               AND NOT is_blocked_pair(${viewerId}::uuid, ${targetId}::uuid) AS ok`,
      );
      if (!ok?.ok) return 'missing';
      await tx.execute(sql`
        INSERT INTO hidden_profiles (user_id, hidden_user_id)
        VALUES (${viewerId}::uuid, ${targetId}::uuid) ON CONFLICT DO NOTHING`);
      return 'hidden';
    }),
  unhide: (viewerId, targetId) =>
    withMemberTx(database, viewerId, async (tx) => {
      await tx.execute(sql`
        DELETE FROM hidden_profiles
         WHERE user_id = ${viewerId}::uuid AND hidden_user_id = ${targetId}::uuid`);
      const [known] = await rows<{ known: boolean }>(
        tx,
        sql`SELECT EXISTS (SELECT 1 FROM users WHERE id = ${targetId}::uuid) AS known`,
      );
      return known?.known ? 'shown' : 'missing';
    }),
});
