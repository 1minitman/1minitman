import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { MatchReader, MatchRow } from '../application/match-view';

// `GET /v1/matches/{id}` on PostgreSQL (MOD-07-API-06, P-0432), as the member: `profiles_read`
// RLS applies to the other member's profile.

const rows = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as T[];

export const postgresMatchReader = (database: Database): MatchReader => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  return {
    role: (memberId) =>
      as(memberId, async (tx) => {
        const [row] = await rows<{ role: string }>(
          tx,
          sql`SELECT role::text AS role FROM users WHERE id = ${memberId}::uuid`,
        );
        return row?.role ?? null;
      }),
    match: (memberId, matchId) =>
      as(memberId, async (tx) => {
        const [row] = await rows<{
          id: string;
          kind: 'match' | 'maybe';
          status: string;
          intro_session_id: string | null;
          intro_expires_at: string;
          created_at: string;
          other_id: string;
          nickname: string;
          age: number;
          is_verified: boolean;
          main_photo: string | null;
          distance_km: number | null;
          shared: string[];
          invisible: boolean;
        }>(
          tx,
          sql`
          WITH m AS (
            SELECT m.*, CASE WHEN m.user_a = ${memberId}::uuid THEN m.user_b ELSE m.user_a END AS other
              FROM matches m
             WHERE m.id = ${matchId}::uuid
               AND ${memberId}::uuid IN (m.user_a, m.user_b))
          SELECT m.id::text AS id, m.kind::text AS kind, m.status::text AS status,
                 i.id::text AS intro_session_id, m.intro_expires_at, m.created_at,
                 m.other::text AS other_id, p.nickname,
                 date_part('year', age(current_date, p.birth_date))::int AS age, u.is_verified,
                 (SELECT a.id::text FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
                   WHERE pm.user_id = m.other AND pm.is_main AND a.status = 'active'
                     AND a.moderation_status = 'approved' AND a.deleted_at IS NULL
                   LIMIT 1) AS main_photo,
                 CASE WHEN p.show_distance AND p.location IS NOT NULL AND v.location IS NOT NULL
                      THEN ST_Distance(p.location, v.location) / 1000 END AS distance_km,
                 ARRAY(SELECT mine.set_key || ':' || o.key FROM profile_answers mine
                         JOIN profile_answers theirs ON theirs.option_id = mine.option_id
                         JOIN options o ON o.id = mine.option_id
                        WHERE mine.user_id = ${memberId}::uuid AND theirs.user_id = m.other
                          AND NOT o.is_prefer_not_to_say
                        ORDER BY mine.set_key, o.sort, o.key) AS shared,
                 p.presence_pref = 'invisible' AS invisible
            FROM m
            JOIN profiles p ON p.user_id = m.other
            JOIN users u ON u.id = m.other
            LEFT JOIN profiles v ON v.user_id = ${memberId}::uuid
            LEFT JOIN intro_sessions i ON i.match_id = m.id`,
        );
        if (!row) return null;
        return {
          id: row.id,
          kind: row.kind,
          status: row.status,
          introSessionId: row.intro_session_id,
          introExpiresAt: new Date(row.intro_expires_at).toISOString(),
          createdAt: new Date(row.created_at).toISOString(),
          other: {
            userId: row.other_id,
            nickname: row.nickname,
            age: Number(row.age),
            isVerified: row.is_verified,
            mainPhotoMediaId: row.main_photo,
            distanceKm: row.distance_km === null ? null : Number(row.distance_km),
            sharedSpecs: row.shared,
            invisible: row.invisible,
          },
        } satisfies MatchRow;
      }),
    markSeen: (memberId, matchId) =>
      as(memberId, async (tx) => {
        await tx.execute(sql`
          UPDATE matches
             SET seen_by_a_at = CASE WHEN user_a = ${memberId}::uuid
                                     THEN coalesce(seen_by_a_at, now()) ELSE seen_by_a_at END,
                 seen_by_b_at = CASE WHEN user_b = ${memberId}::uuid
                                     THEN coalesce(seen_by_b_at, now()) ELSE seen_by_b_at END
           WHERE id = ${matchId}::uuid AND ${memberId}::uuid IN (user_a, user_b)`);
      }),
    config: async (key) => {
      const [row] = await database.db.execute<{ value: unknown }>(
        sql`SELECT value FROM remote_config WHERE key = ${key}`,
      );
      return row?.value;
    },
  };
};
