import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { MatchReader, MatchRow } from '../application/match-view';
import type { MatchCursor } from '../domain/matches';

// `GET /v1/matches/{id}` (MOD-07-API-06, P-0432) and `GET /v1/matches` (MOD-08-API-02, P-0447) on
// PostgreSQL, as the member: `matches_member_read` (migration 0075) shows only the member's own
// matches, `v_fresh_matches` runs with the member's rights, and `profiles_read` applies to the
// other member's profile, so a hidden or blocked member's match is not shown.

const rows = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as T[];

interface Row {
  id: string;
  kind: 'match' | 'maybe';
  status: string;
  intro_session_id: string | null;
  intro_status: string | null;
  intro_outcome: string | null;
  /** Whether the member's own intro decision is Move on (`intro_decisions_own_read`). */
  moved_on_by_me: boolean;
  decide_by: string | null;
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
}

/**
 * The member's matches chosen by `matches` (a query over `matches m` that returns `m.*`), with the
 * other member's card facts and the intro session, in `order`.
 */
const matchRows = (memberId: string, matches: SQL, order: SQL) => sql`
  WITH m AS (
    SELECT m.*, CASE WHEN m.user_a = ${memberId}::uuid THEN m.user_b ELSE m.user_a END AS other
      FROM (${matches}) m)
  SELECT m.id::text AS id, m.kind::text AS kind, m.status::text AS status,
         i.id::text AS intro_session_id, i.status::text AS intro_status, i.decide_by,
         i.outcome AS intro_outcome,
         EXISTS (SELECT 1 FROM intro_decisions d
                  WHERE d.intro_session_id = i.id AND d.user_id = ${memberId}::uuid
                    AND d.decision = 'move_on') AS moved_on_by_me,
         m.intro_expires_at, m.created_at,
         m.other::text AS other_id, p.nickname,
         date_part('year', age(current_date, p.birth_date))::int AS age, u.is_verified,
         (SELECT a.id::text FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
           WHERE pm.user_id = m.other AND pm.is_main AND a.status = 'active'
             AND a.moderation_status = 'approved' AND a.deleted_at IS NULL
           LIMIT 1) AS main_photo,
         CASE WHEN p.show_distance AND p.location IS NOT NULL AND v.location IS NOT NULL
              THEN ST_Distance(p.location, v.location) / 1000 END AS distance_km,
         -- Migration 0123 (TRX-306): consent-gated keys only on this live full match, under
         -- both consents, while my answer is older than the match.
         shared_spec_keys(${memberId}::uuid, m.other, m.id) AS shared,
         -- P-1030: never "active now" for an invisible member, nor one whose D17 "Show active
         -- status" is off (the presence writer keeps no key for them either).
         (p.presence_pref = 'invisible' OR NOT coalesce(os.show_active_status, true)) AS invisible
    FROM m
    JOIN profiles p ON p.user_id = m.other
    JOIN users u ON u.id = m.other
    LEFT JOIN user_settings os ON os.user_id = m.other
    LEFT JOIN profiles v ON v.user_id = ${memberId}::uuid
    LEFT JOIN intro_sessions i ON i.match_id = m.id
   ${order}`;

const iso = (value: string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

/**
 * P-1032 (TRX-808; coordinator ruling, 25 Dec 2026): a match ended by a Move on reads, for every
 * member but the one who moved on (including one who chose Keep first), as an intro that expired
 * (`intro_expired`, the intro `expired`), as `intro.expire` leaves one; the mover still reads
 * `moved_on`. The stored rows are left as they are.
 */
const movedOnHidden = (row: Row): boolean =>
  row.status === 'moved_on' &&
  row.intro_status === 'decided' &&
  row.intro_outcome === 'moved_on' &&
  !row.moved_on_by_me;

const toMatchRow = (row: Row): MatchRow => ({
  id: row.id,
  kind: row.kind,
  status: movedOnHidden(row) ? 'intro_expired' : row.status,
  introSessionId: row.intro_session_id,
  introExpiresAt: new Date(row.intro_expires_at).toISOString(),
  createdAt: new Date(row.created_at).toISOString(),
  introStatus: movedOnHidden(row) ? 'expired' : row.intro_status,
  decideBy: iso(row.decide_by),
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
});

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
        const [row] = await rows<Row>(
          tx,
          matchRows(
            memberId,
            // P-1030 (H2, H3): a live match only. Expired, moved on, unmatched, blocked or closed
            // answers as an unknown id does (404), so a blocked status is never shown.
            sql`SELECT * FROM matches
                 WHERE id = ${matchId}::uuid AND ${memberId}::uuid IN (user_a, user_b)
                   AND status = 'active'`,
            sql``,
          ),
        );
        return row ? toMatchRow(row) : null;
      }),
    fresh: (memberId, after: MatchCursor | null, limit) =>
      as(memberId, async (tx) => {
        // `v_fresh_matches`: active, the intro waiting, live or ended, hours left (rule D8). The
        // order and the cursor use created_at to the millisecond, the precision the cursor carries,
        // so two matches in one millisecond are both shown, in id order.
        const at = sql`date_trunc('milliseconds', m.created_at)`;
        const position = after
          ? sql`AND (${at}, m.id) < (${after.createdAt}::timestamptz, ${after.id}::uuid)`
          : sql``;
        const found = await rows<Row>(
          tx,
          matchRows(
            memberId,
            sql`SELECT m.* FROM matches m
                  JOIN v_fresh_matches f ON f.match_id = m.id AND f.user_id = ${memberId}::uuid
                 WHERE true ${position}`,
            sql`ORDER BY date_trunc('milliseconds', m.created_at) DESC, m.id DESC LIMIT ${limit}`,
          ),
        );
        return found.map(toMatchRow);
      }),
    markSeen: (memberId, matchId) =>
      // matches has no member UPDATE policy (migration 0075): the definer function writes the
      // member's own seen column, on a match they are in, and nothing else.
      as(memberId, async (tx) => {
        await tx.execute(sql`SELECT mark_match_seen(${matchId}::uuid)`);
      }),
    config: async (key) => {
      const [row] = await database.db.execute<{ value: unknown }>(
        sql`SELECT value FROM remote_config WHERE key = ${key}`,
      );
      return row?.value;
    },
  };
};
