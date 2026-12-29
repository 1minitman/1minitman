import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type {
  HiddenProfiles,
  HiddenRow,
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
                 u.is_verified, p.intention::text AS intention, p.bio,
                 -- P-1034 (TRX-810): Incognito applies only while they hold discovery.incognito.
                 (p.incognito AND incognito_entitled(u.role)) AS incognito,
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
      // shared_spec_keys() (migration 0123, TRX-306) with no match: the keys both hold in sets
      // shown on the profile, in the order shown. Consent-gated sets are shared only on a match
      // (the match view), never on the spec profile.
      as(viewerId, async (tx) => {
        const [row] = await rows<{ keys: string[] | null }>(
          tx,
          sql`SELECT shared_spec_keys(${viewerId}::uuid, ${targetId}::uuid) AS keys`,
        );
        return row?.keys ?? [];
      }),
    clip: (viewerId, targetId) =>
      // P-0786: the first shown clip by position (a hidden slot, e.g. plan-lapsed, is not shown:
      // `profile_media_shown_read`), active and approved, as the viewer.
      as(viewerId, async (tx) => {
        const [row] = await rows<{ id: string; duration_ms: number | null }>(
          tx,
          sql`
          SELECT a.id::text AS id, a.duration_ms FROM profile_media pm
            JOIN media_assets a ON a.id = pm.media_id
           WHERE pm.user_id = ${targetId}::uuid AND pm.kind = 'clip' AND pm.hidden_reason IS NULL
             AND a.status = 'active' AND a.moderation_status = 'approved' AND a.deleted_at IS NULL
           ORDER BY pm.position, a.id
           LIMIT 1`,
        );
        return row ? { mediaId: row.id, durationMs: row.duration_ms } : null;
      }),
    prompts: (viewerId, targetId) =>
      // P-0786: approved, live answers (`prompt_answers_shown_read`), in position order, as the
      // viewer; the prompt's words come from the catalogue.
      as(viewerId, async (tx) =>
        (
          await rows<{
            id: string;
            position: number;
            prompt_id: number;
            text_key: string;
            kind: 'text' | 'voice';
            text_answer: string | null;
            media_id: string | null;
            voice_duration_ms: number | null;
          }>(
            tx,
            sql`
            SELECT pa.id::text AS id, pa.position::int AS position, pa.prompt_id::int AS prompt_id, p.text_key,
                   pa.kind::text AS kind, pa.text_answer, pa.media_id::text AS media_id,
                   pa.voice_duration_ms
              FROM prompt_answers pa JOIN prompts p ON p.id = pa.prompt_id
             WHERE pa.user_id = ${targetId}::uuid AND pa.moderation_status = 'approved'
               AND pa.removed_at IS NULL
             ORDER BY pa.position`,
          )
        ).map((row) => ({
          id: row.id,
          position: row.position,
          promptId: row.prompt_id,
          textKey: row.text_key,
          kind: row.kind,
          text: row.text_answer,
          mediaId: row.media_id,
          voiceDurationMs: row.voice_duration_ms,
        })),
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
      // P-1020 (TRX-796): a blocked pair answers as an unknown member, as hide does, so unhide
      // never tells a blocked id from an unknown one; nothing is changed for either.
      const [known] = await rows<{ known: boolean }>(
        tx,
        sql`SELECT EXISTS (SELECT 1 FROM users WHERE id = ${targetId}::uuid)
                   AND NOT is_blocked_pair(${viewerId}::uuid, ${targetId}::uuid) AS known`,
      );
      if (!known?.known) return 'missing';
      await tx.execute(sql`
        DELETE FROM hidden_profiles
         WHERE user_id = ${viewerId}::uuid AND hidden_user_id = ${targetId}::uuid`);
      return 'shown';
    }),
  // As the viewer: `profiles_read`, `profile_media_shown_read` and `media_assets_shown_read` give
  // the nickname and main photo only of someone still shown to them, so a member blocked either
  // way or hidden by their profile comes back with neither. A member deleted since is checked
  // here, as list_my_blocks() checks it (RLS leaves their profile row readable until erasure).
  // The row stays in every case, so they can be shown again (P-0752).
  list: (viewerId, input) =>
    withMemberTx(database, viewerId, async (tx) => {
      const after = input.cursor
        ? sql`AND (hp.created_at, hp.hidden_user_id) <
                  (timestamptz 'epoch' + (${input.cursor.key}::bigint / 1000000) * interval '1 second'
                     + (${input.cursor.key}::bigint % 1000000) * interval '1 microsecond',
                   ${input.cursor.id}::uuid)`
        : sql``;
      const found = await rows<{
        user_id: string;
        hidden_at: string;
        hidden_key: string;
        nickname: string | null;
        main_photo: string | null;
      }>(
        tx,
        sql`
        SELECT hp.hidden_user_id::text AS user_id, hp.created_at AS hidden_at,
               ((extract(epoch from hp.created_at) * 1000000)::bigint)::text AS hidden_key,
               CASE WHEN gone THEN NULL ELSE p.nickname END AS nickname,
               CASE WHEN gone THEN NULL ELSE
                 (SELECT a.id::text FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
                   WHERE pm.user_id = hp.hidden_user_id AND pm.is_main AND a.status = 'active'
                     AND a.moderation_status = 'approved' AND a.deleted_at IS NULL LIMIT 1)
               END AS main_photo
          FROM hidden_profiles hp
          LEFT JOIN users u ON u.id = hp.hidden_user_id
          CROSS JOIN LATERAL (SELECT (u.id IS NULL OR u.status = 'deleted'
                                      OR u.deleted_at IS NOT NULL) AS gone) g
          LEFT JOIN profiles p ON p.user_id = hp.hidden_user_id
         WHERE hp.user_id = ${viewerId}::uuid ${after}
         ORDER BY hp.created_at DESC, hp.hidden_user_id DESC
         LIMIT ${input.limit}`,
      );
      return found.map((row): HiddenRow => ({
        userId: row.user_id,
        hiddenAt: new Date(row.hidden_at).toISOString(),
        key: row.hidden_key,
        nickname: row.nickname,
        mainPhotoMediaId: row.main_photo,
      }));
    }),
});
