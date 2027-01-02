import { sql, type SQL } from 'drizzle-orm';
import type { DeckTab } from '../application/deck-ports';

/**
 * Every exclusion of `discovery_candidates()` (migration 0333's pool, kept by 0341), by id. Each is applied again,
 * live, to every cached page before its ids become cards (`page`), by `deck_recheck()` (migration
 * 0338, P-1160), the one copy of the rules the deck's card read uses (`deckRecheck` below). It is a
 * SECURITY DEFINER with the 0007 actor guard, so it also reads the candidate's own rows (their age
 * range, wanted genders and cooldown towards the viewer) that the viewer's transaction cannot.
 * deck-recheck.integration.test.ts pins md5(pg_get_functiondef()) of both functions and proves each
 * rule on a cached list, so a change to either fails until this list is reviewed.
 */
export const DECK_EXCLUSIONS = {
  /** Not the viewer. */
  self: 'page',
  /** The candidate's profile is not hidden. */
  hidden: 'page',
  /** The candidate has not paused their profile (P-1441, migration 0383). */
  paused: 'page',
  /** The candidate's account is active. */
  status: 'page',
  /** for_you: within the viewer's distance (at least 2 km), both points known. */
  distance: 'page',
  /** international: in one of the viewer's chosen countries, never the viewer's home country. */
  countries: 'page',
  /** The candidate's age is within the viewer's age range. */
  ageForViewer: 'page',
  /** The viewer's age is within the candidate's age range. */
  ageForCandidate: 'page',
  /** The candidate's gender is one the viewer asks to see. */
  showMeViewer: 'page',
  /** The viewer's gender is one the candidate asks to see. */
  showMeCandidate: 'page',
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
  cooldownCandidate: 'page',
  /** No live Like or Somewhat of the viewer's, and no second Pass. */
  reactions: 'page',
  /** Incognito (while entitled) only towards members the candidate liked. */
  incognito: 'page',
  /** No live `discovery` restriction on the candidate. */
  restriction: 'page',
  /** Deal-breakers, when the viewer holds the entitlement. */
  dealbreakers: 'page',
} as const satisfies Record<string, 'page'>;

export type DeckExclusion = keyof typeof DECK_EXCLUSIONS;

/** The tabs `discovery_candidates()` and `deck_recheck()` serve; any other is refused (22023). */
export type RecheckTab = Extract<DeckTab, 'for_you' | 'international'>;

export const isRecheckTab = (tab: DeckTab): tab is RecheckTab =>
  tab === 'for_you' || tab === 'international';

export interface DeckRecheckScope {
  tab: RecheckTab;
  /** The viewer holds `profile.premium_sections` (deal-breakers apply), as the list's builder. */
  dealbreakers: boolean;
}

/**
 * The ids of `ids` that still belong in the viewer's deck, as a one-column subquery (`id`): every
 * rule of `DECK_EXCLUSIONS`, through `deck_recheck()`. Run in the viewer's member transaction (the
 * function's actor guard refuses another viewer). Without the viewer's own profile, none.
 *
 * For server-held deck lists only (the viewer's cached `feed:{user}:{tab}` list or a fresh
 * `discovery_candidates()` result); never pass ids from a request. At most `DECK_CACHE_SIZE` (50)
 * ids; the function refuses more (22023). Its one caller is the deck reader's `cards()`
 * (deck-recheck-callers.test.ts).
 */
export const deckRecheck = (
  viewerId: string,
  scope: DeckRecheckScope,
  ids: readonly string[],
): SQL =>
  sql`SELECT id FROM deck_recheck(${viewerId}::uuid, ${scope.tab},
                                  ARRAY[${sql.join(
                                    ids.map((id) => sql`${id}::uuid`),
                                    sql`, `,
                                  )}]::uuid[], ${scope.dealbreakers}) AS id`;
