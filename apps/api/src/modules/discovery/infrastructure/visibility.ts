import { sql, type SQL } from 'drizzle-orm';

/**
 * Whether the member of the `profiles` row aliased `alias` may be shown to the viewer at all
 * (MOD-07 rule 12's visibility part; P-0428). One definition: the deck's candidate query (follow-up) and the spec
 * profile read (MOD-07-API-05) both use it.
 *
 * - not the viewer;
 * - an `active` account (so restricted, suspended and banned ones are out) whose profile is not
 *   hidden;
 * - not blocked either way (`is_blocked_pair`);
 * - not hidden by the viewer (`hidden_profiles`, POST /v1/specs/{id}/hide).
 *
 * `alias` is quoted as an identifier (`sql.identifier`); it is chosen by the caller, never member
 * input.
 */
export const visibleToViewer = (viewerId: string, alias: string): SQL => {
  const p = sql.identifier(alias);
  return sql`(
    ${p}.user_id <> ${viewerId}::uuid
    AND NOT ${p}.is_hidden
    AND ${p}.paused_at IS NULL
    AND EXISTS (SELECT 1 FROM users vu WHERE vu.id = ${p}.user_id AND vu.status = 'active')
    AND NOT is_blocked_pair(${viewerId}::uuid, ${p}.user_id)
    AND NOT EXISTS (SELECT 1 FROM hidden_profiles hp
                     WHERE hp.user_id = ${viewerId}::uuid AND hp.hidden_user_id = ${p}.user_id)
  )`;
};
