import { sql, type SQL } from 'drizzle-orm';

// Another member as the viewer may see them: the chat thread's header (ThreadOther, P-0837) and the
// activity inbox's actor (P-1415, TRX-1190) take it from here, so the inbox never shows more than
// chat. Run as the viewer (`withMemberTx`): the profile join applies `profiles_read` (the viewer's
// own profile, or one that is not hidden and not in a block either way, migration 0007), so an
// unreadable profile gives no nickname, no photo and no verification.

/** A media asset id only when it is active and approved (MOD-04 rule 9). */
export const usablePhoto = (mediaId: SQL) => sql`(
  SELECT a.id::text FROM media_assets a
   WHERE a.id = ${mediaId} AND a.status = 'active' AND a.moderation_status = 'approved'
     AND a.deleted_at IS NULL)`;

/**
 * `LATERAL (…)` for one member, to join as `LEFT JOIN ${otherMemberCard(id)} card ON true`, with
 * `readable` (the viewer may read their profile), `nickname`, `photo` (a usable main photo's media
 * id, signed by the caller) and `is_verified` (shown only with a readable profile).
 */
export const otherMemberCard = (userId: SQL) => sql`LATERAL (
  SELECT p.user_id IS NOT NULL AS readable, p.nickname,
         ${usablePhoto(sql`pm.media_id`)} AS photo,
         coalesce(p.user_id IS NOT NULL AND u.is_verified, false) AS is_verified
    FROM users u
    LEFT JOIN profiles p ON p.user_id = u.id
    LEFT JOIN profile_media pm ON pm.user_id = p.user_id AND pm.is_main
   WHERE u.id = ${userId})`;
