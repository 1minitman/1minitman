// MOD-07-API-02 (P-0428, TRX-233): the deck's pure rules (MOD-07 plan rules 13, 15, 16, 17). No
// clock, database or framework.

/**
 * Rule 13: 50 candidates cached, 10 served. P-1183 (TRX-957, coordinator 28 Dec 2026): refilled in
 * the background when a page leaves fewer than three pages unserved (was 15; three pages after the
 * load measure showed lists emptying before a two-page refill landed), so the next list is ready
 * before it is needed.
 */
export const DECK_CACHE_SIZE = 50;
export const DECK_PAGE_SIZE = 10;
export const DECK_REFILL_BELOW = 3 * DECK_PAGE_SIZE;
/**
 * Rule 13's 15-minute freshness, kept by a background refill (P-1183, stale-while-revalidate): a
 * list older than this is still served, and a refill is queued. Exclusions stay live through
 * `deck_recheck()` on every page (P-1155), so only newly eligible members wait for the refill.
 */
export const DECK_FRESH_SECONDS = 15 * 60;

/** A cached list as the deck keeps it (P-1183): its build stamp, local day and build time. */
export interface CachedDeck<T = DeckCandidate> {
  candidates: readonly T[];
  /** Unique per build: the deck's remainder never replaces a list built after it was read. */
  stamp: string;
  /** The member's local day it was built for; another day's list is not served. */
  day: string;
  /** Epoch milliseconds. */
  builtAt: number;
}

/** Past rule 13's freshness: still served, and refilled in the background. */
export const isStale = (builtAt: number, now: number): boolean =>
  now - builtAt >= DECK_FRESH_SECONDS * 1000;

/** Seeded `discovery.distance_bands_km` (migration 0066) and `discovery.scarcity_threshold`. */
export const DEFAULT_DISTANCE_BANDS_KM = [2, 5, 10, 25, 50, 100] as const;
export const DEFAULT_SCARCITY_THRESHOLD = 5;

/** Rule 12's last-active facts, as buckets only (coordinator, 17 Dec 2026): never a timestamp. */
export const LAST_ACTIVE_BUCKETS = ['today', 'this_week', 'older'] as const;
export type LastActive = (typeof LAST_ACTIVE_BUCKETS)[number];

/** Tabs with a rule (plan §4.1, D1). Nearby and New have none yet (GAP-MOD07-32, GAP-MOD07-33). */
export const SOURCED_DECK_TABS = ['for_you', 'international'] as const;

/**
 * One candidate as the discovery query (`discovery_candidates()`, migration 0194) returns it: rule
 * 12 already applied and rule 13's order already decided there, on these coarse facts only.
 */
export interface DeckCandidate {
  userId: string;
  /** In a live Spotlight rotation. */
  spotlight: boolean;
  /** Catalogue option keys the viewer and the candidate share (`shared_spec_keys()`). */
  sharedSpecs: readonly string[];
  lastActive: LastActive;
  /** Rule 15's band ("5", "100+"); null without both points or when the candidate hides it. */
  distanceBand: string | null;
}

/**
 * One page from the cached candidates: the first `size` not served today (no repeat within a day), and
 * the ids left after it (served ones dropped).
 */
export const servePage = <T extends { userId: string }>(
  cached: readonly T[],
  servedToday: ReadonlySet<string>,
  size: number = DECK_PAGE_SIZE,
): { page: T[]; rest: T[] } => {
  const fresh = cached.filter((candidate) => !servedToday.has(candidate.userId));
  return { page: fresh.slice(0, size), rest: fresh.slice(size) };
};

/**
 * How many cards a page may hold (rule 11, GAP-MOD07-07): never more unreacted cards in the
 * member's hands than the quota left, so paging cannot pass the cap without reacting. No cap: a
 * full page.
 */
export const pageAllowance = (remaining: number | null, outstanding: number): number =>
  remaining === null
    ? DECK_PAGE_SIZE
    : Math.max(0, Math.min(DECK_PAGE_SIZE, remaining - outstanding));

export const needsRefill = (remaining: number): boolean => remaining < DECK_REFILL_BELOW;

/** `discovery.distance_bands_km`: positive whole kilometres, ascending, each once; else the seed. */
export const parseDistanceBands = (value: unknown): number[] => {
  const bands = Array.isArray(value)
    ? [...new Set(value.filter((v): v is number => Number.isInteger(v) && v > 0))].sort(
        (a, b) => a - b,
      )
    : [];
  return bands.length > 0 ? bands : [...DEFAULT_DISTANCE_BANDS_KM];
};

/**
 * GAP-MOD07-06 (P-0777, TRX-552): `discovery.distance_steps_km` (migration 0224), the radii the
 * scarcity card offers to widen to, ascending, within the preferences' 1–500 km. Unlike the card
 * bands they go up to the preferences' maximum. A missing or invalid list gives null: no
 * suggestion, never an error.
 */
export const DISTANCE_STEP_MAX_KM = 500;

export const parseDistanceSteps = (value: unknown): number[] | null => {
  if (!Array.isArray(value) || value.length === 0) return null;
  let previous = 0;
  for (const step of value) {
    if (!Number.isInteger(step) || step <= previous || step > DISTANCE_STEP_MAX_KM) return null;
    previous = step as number;
  }
  return value as number[];
};

/** The smallest step strictly above the member's saved radius; null at or past the last one. */
export const suggestedDistance = (
  currentKm: number,
  steps: readonly number[] | null,
): number | null => steps?.find((step) => step > currentKm) ?? null;

/**
 * Rule 15: never a distance, only a band: the smallest band's upper bound in km that holds the
 * distance ("5"), or past the last band its bound with a plus ("100+"); null without a distance.
 */
export const distanceBand = (
  distanceKm: number | null,
  bands: readonly number[],
): string | null => {
  if (distanceKm === null || !Number.isFinite(distanceKm) || distanceKm < 0) return null;
  const band = bands.find((bound) => distanceKm <= bound);
  return band !== undefined ? String(band) : `${bands[bands.length - 1] ?? 0}+`;
};

/** Rule 16: the scarcity card only while the city's new verified members are below the threshold. */
export const showScarcity = (joinedThisWeek: number, threshold: number): boolean =>
  joinedThisWeek < threshold;

export const positiveIntOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback;

/** ES1 (GAP-MOD07-15): nobody matches the filters, or everyone who does was served today. */
export const emptyReason = (candidates: number): 'no_candidates' | 'seen_all_today' =>
  candidates === 0 ? 'no_candidates' : 'seen_all_today';
