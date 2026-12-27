import { sql, type SQL } from 'drizzle-orm';
import type { DeckTab } from '../application/deck-ports';
import { visibleToViewer } from './visibility';

/**
 * Every exclusion of `discovery_candidates()` (migration 0333's pool), by id. `page`: applied again,
 * live, to each cached page before its ids become cards (`deckRecheck` below). `list`: applied when
 * the list is built only (the facts are another member's rows the viewer's transaction cannot read).
 * deck-recheck.integration.test.ts pins md5(pg_get_functiondef(discovery_candidates)) and proves
 * each `page` rule on a cached list, so a change to the function fails until this list is reviewed.
 */
export const DECK_EXCLUSIONS = {
  /** Not the viewer. */
  self: 'page',
  /** The candidate's profile is not hidden. */
  hidden: 'page',
  /** The candidate's account is active. */
  status: 'page',
  /** for_you: within the viewer's distance (at least 2 km), both points known. */
  distance: 'page',
  /** international: in one of the viewer's chosen countries, never the viewer's home country. */
  countries: 'page',
  /** The candidate's age is within the viewer's age range. */
  ageForViewer: 'page',
  /** The viewer's age is within the candidate's age range. */
  ageForCandidate: 'list',
  /** The candidate's gender is one the viewer asks to see. */
  showMeViewer: 'page',
  /** The viewer's gender is one the candidate asks to see. */
  showMeCandidate: 'list',
  /** The candidate's intention is one of the viewer's (when the viewer names any). */
  intentions: 'page',
  /** Verified members only, when the viewer asks for it. */
  verifiedOnly: 'page',
  /** Active in the last 7 days, when the viewer asks for it. */
  activeThisWeek: 'page',
  /** No live block by the viewer. */
  blockedByViewer: 'page',
  /** No live block by the candidate. */
  blockedByCandidate: 'page',
  /** Not hidden by the viewer. */
  hiddenByViewer: 'page',
  /** No live pair cooldown of the viewer's (Pass, Move on, unmatch, unblock). */
  cooldownViewer: 'page',
  /** No live pair cooldown of the candidate's. */
  cooldownCandidate: 'list',
  /** No live Like or Somewhat of the viewer's, and no second Pass. */
  reactions: 'page',
  /** Incognito (while entitled) only towards members the candidate liked. */
  incognito: 'page',
  /** No live `discovery` restriction on the candidate. */
  restriction: 'page',
  /** Deal-breakers, when the viewer holds the entitlement. */
  dealbreakers: 'page',
} as const satisfies Record<string, 'page' | 'list'>;

export type DeckExclusion = keyof typeof DECK_EXCLUSIONS;

export interface DeckRecheckScope {
  tab: DeckTab;
  /** The viewer holds `profile.premium_sections` (deal-breakers apply), as the list's builder. */
  dealbreakers: boolean;
}

/**
 * Whether the member of the `profiles` row `profile` and the `users` row `user` still belongs in the
 * viewer's deck: every `page` rule of `DECK_EXCLUSIONS`, with the predicates of 0333's pool. Aliases
 * are quoted as identifiers and chosen by the caller, never member input. Without the viewer's own
 * profile, nothing (as the function returns no rows).
 */
export const deckRecheck = (
  viewerId: string,
  scope: DeckRecheckScope,
  profile: string,
  user: string,
): SQL => {
  const p = sql.identifier(profile);
  const u = sql.identifier(user);
  const viewer = sql`${viewerId}::uuid`;
  const place =
    scope.tab === 'for_you'
      ? sql`vp.location IS NOT NULL AND ${p}.location IS NOT NULL
            AND ST_DWithin(${p}.location, vp.location,
                           GREATEST(COALESCE(vpp.max_distance_km, 500), 2) * 1000.0)`
      : scope.tab === 'international'
        ? sql`${p}.country IN (SELECT ic.country FROM international_countries ic
                                WHERE ic.user_id = ${viewer}
                                  AND ic.country IS DISTINCT FROM
                                      (SELECT vu.country FROM users vu WHERE vu.id = ${viewer}))`
        : sql`false`;
  const dealbreakers = scope.dealbreakers
    ? sql`AND dealbreaker_match_count(${viewer}, ARRAY[${p}.user_id]) = 1`
    : sql``;
  return sql`(
    -- self, hidden, status, blocks either way, the viewer's hides.
    ${visibleToViewer(viewerId, profile)}
    AND EXISTS (
      SELECT 1 FROM profiles vp LEFT JOIN partner_preferences vpp ON vpp.user_id = vp.user_id
       WHERE vp.user_id = ${viewer}
         -- distance or countries.
         AND ${place}
         -- ageForViewer, showMeViewer, intentions, verifiedOnly, activeThisWeek.
         AND date_part('year', age(current_date, ${p}.birth_date))::int
             BETWEEN COALESCE(vpp.age_min, 18) AND COALESCE(vpp.age_max, 99)
         AND (COALESCE(vpp.show_me, vp.interested_in) = 'both'
              OR (COALESCE(vpp.show_me, vp.interested_in) = 'men' AND ${p}.gender = 'man')
              OR (COALESCE(vpp.show_me, vp.interested_in) = 'women' AND ${p}.gender = 'woman'))
         AND (vpp.intentions IS NULL OR ${p}.intention = ANY (vpp.intentions))
         AND (NOT COALESCE(vpp.verified_only, false) OR ${u}.is_verified)
         AND (NOT COALESCE(vpp.active_this_week, false)
              OR ${u}.last_active_at >= now() - interval '7 days'))
    -- cooldownViewer.
    AND NOT EXISTS (SELECT 1 FROM pair_cooldowns pc
                     WHERE pc.user_id = ${viewer} AND pc.other_id = ${p}.user_id
                       AND pc.until > now())
    -- reactions.
    AND NOT EXISTS (SELECT 1 FROM reactions r
                     WHERE r.actor_id = ${viewer} AND r.target_id = ${p}.user_id
                       AND ((r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL)
                         OR (r.kind = 'pass' AND r.pass_count >= 2)))
    -- incognito (P-1034, TRX-810: only while entitled).
    AND NOT (${p}.incognito AND incognito_entitled(${u}.role)
             AND NOT EXISTS (SELECT 1 FROM reactions r
                              WHERE r.actor_id = ${p}.user_id AND r.target_id = ${viewer}
                                AND r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL))
    -- restriction.
    AND NOT EXISTS (SELECT 1 FROM account_restrictions ar
                     WHERE ar.user_id = ${p}.user_id AND 'discovery' = ANY (ar.scope)
                       AND ar.lifted_at IS NULL AND ar.starts_at <= now()
                       AND (ar.ends_at IS NULL OR ar.ends_at > now()))
    -- dealbreakers.
    ${dealbreakers}
  )`;
};
