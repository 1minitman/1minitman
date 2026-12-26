import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { CardRow, DeckReader } from '../application/deck-ports';
import { memberLocalDay } from './member-local-day';
import { visibleToViewer } from './visibility';

// PostgreSQL side of the deck's own reads (MOD-07-API-02): the cards' rows, the viewer's city and
// filters, the scarcity count, the markets and the waitlist. Base tables only; the discovery query
// itself is the follow-up's (CandidateSource). `localDay` defaults to MOD-07-API-04's
// `memberLocalDay`.

export const postgresDeckReader = (
  database: Database,
  localDay: (memberId: string) => Promise<string> = (memberId) =>
    withMemberTx(database, memberId, (tx) => memberLocalDay(tx, memberId, new Date())),
): DeckReader => {
  const read = <T>(memberId: string, run: Parameters<typeof withMemberTx<T>>[2]) =>
    withMemberTx(database, memberId, run);
  return {
    localDay,
    async cityOf(memberId) {
      // The name comes with the id in the same read, for the scarcity copy (GAP-MOD07-43).
      const [row] = await read(memberId, (tx) =>
        tx.execute<{ city_id: number; name: string }>(
          sql`SELECT p.city_id, c.name FROM profiles p JOIN cities c ON c.id = p.city_id
               WHERE p.user_id = ${memberId}::uuid`,
        ),
      );
      return row ? { id: Number(row.city_id), name: row.name } : null;
    },
    async filters(memberId) {
      const [row] = await read(memberId, (tx) =>
        tx.execute<{ max_distance_km: number; age_min: number; age_max: number }>(sql`
          SELECT COALESCE(pp.max_distance_km, (
                   -- No preferences row: discovery.default_distance_km, held to the column's
                   -- 1 to 500 km CHECK, else 25 (P-1000; the key was never read before).
                   SELECT CASE WHEN jsonb_typeof(rc.value) = 'number'
                                AND (rc.value)::numeric = trunc((rc.value)::numeric)
                                AND (rc.value)::numeric BETWEEN 1 AND 500
                               THEN (rc.value)::int END
                     FROM remote_config rc WHERE rc.key = 'discovery.default_distance_km'), 25)
                   AS max_distance_km,
                 COALESCE(pp.age_min, 18) AS age_min, COALESCE(pp.age_max, 45) AS age_max
            FROM (SELECT 1) one LEFT JOIN partner_preferences pp ON pp.user_id = ${memberId}::uuid`),
      );
      return {
        max_distance_km: Number(row?.max_distance_km ?? 25),
        age_min: Number(row?.age_min ?? 18),
        age_max: Number(row?.age_max ?? 45),
      };
    },
    async cards(viewerId, ids) {
      if (ids.length === 0) return [];
      // Cached candidates are re-checked here: `profiles_read` does not see `users.status` or the
      // viewer's own hides, so a member banned, suspended or hidden since the cache was built
      // would still become a card for up to 15 minutes (reviewer, #426). `visibleToViewer` is the
      // one fragment. Card photos: the main photo, approved and active only (rule 9, MOD-04); the
      // schema already refuses an active photo that is not approved (`media_assets` CHECK), so the
      // `moderation_status` test is a second guard that no row can reach today.
      const rows = await read(viewerId, (tx) =>
        tx.execute<Record<string, unknown>>(sql`
          SELECT u.id::text AS user_id, p.nickname,
                 date_part('year', age(current_date, p.birth_date))::int AS age, u.is_verified,
                 (SELECT a.id::text FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
                   WHERE pm.user_id = u.id AND pm.is_main AND a.status = 'active'
                     AND a.moderation_status = 'approved' AND a.deleted_at IS NULL LIMIT 1) AS main_photo,
                 p.presence_pref = 'invisible' AS invisible
            FROM users u JOIN profiles p ON p.user_id = u.id
           WHERE u.id IN (${sql.join(
             ids.map((id) => sql`${id}::uuid`),
             sql`, `,
           )})
             AND ${visibleToViewer(viewerId, 'p')}
             -- P-1034 (TRX-810): a member who turned Incognito on since the cache was built, and
             -- has no live Like or Somewhat to the viewer, is no longer a card (rule 14).
             AND NOT (p.incognito AND incognito_entitled(u.role)
                      AND NOT EXISTS (SELECT 1 FROM reactions r
                                       WHERE r.actor_id = p.user_id
                                         AND r.target_id = ${viewerId}::uuid
                                         AND r.kind IN ('like', 'somewhat')
                                         AND r.undone_at IS NULL))`),
      );
      return rows.map((row): CardRow => ({
        userId: String(row.user_id),
        nickname: String(row.nickname),
        age: Number(row.age),
        isVerified: row.is_verified === true,
        mainPhotoMediaId: (row.main_photo as string | null) ?? null,
        invisible: row.invisible === true,
      }));
    },
    async joinedThisWeek(memberId, cityId) {
      // Real counts only (rule 16): verified, active members of the city who joined in the last 7
      // days, as the viewer may see them (profiles_read leaves out hidden and blocked profiles).
      const [row] = await read(memberId, (tx) =>
        tx.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM users u JOIN profiles p ON p.user_id = u.id
           WHERE p.city_id = ${cityId} AND u.is_verified AND u.status = 'active'
             AND u.created_at >= now() - interval '7 days'`),
      );
      return Number(row?.n ?? 0);
    },
    async otherMarketOpen(memberId) {
      const [row] = await read(memberId, (tx) =>
        tx.execute<{ open: boolean }>(sql`
          SELECT EXISTS (SELECT 1 FROM cities c, users u
                          WHERE u.id = ${memberId}::uuid AND c.market_status = 'live'
                            AND c.country IS DISTINCT FROM u.country) AS open`),
      );
      return row?.open === true;
    },
    async waitlistCount(memberId) {
      // Rule 17's "Opening soon": a count from 0066's function; the rows stay unreadable here.
      const [row] = await read(memberId, (tx) =>
        tx.execute<{ n: number }>(sql`
          SELECT waitlist_count_outside(u.country) AS n FROM users u WHERE u.id = ${memberId}::uuid`),
      );
      return Number(row?.n ?? 0);
    },
    async config(key) {
      const [row] = await database.db.execute<{ value: unknown }>(
        sql`SELECT value FROM remote_config WHERE key = ${key}`,
      );
      return row?.value;
    },
  };
};
