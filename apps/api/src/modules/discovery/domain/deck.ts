// MOD-07-API-02 (P-0428, TRX-233): the deck's pure rules (MOD-07 plan rules 13, 15, 16, 17). No
// clock, database or framework.

/** Rule 13: 50 candidates cached, 10 served, refilled when fewer than 15 are left. */
export const DECK_CACHE_SIZE = 50;
export const DECK_PAGE_SIZE = 10;
export const DECK_REFILL_BELOW = 15;

/** Seeded `discovery.distance_bands_km` (migration 0066) and `discovery.scarcity_threshold`. */
export const DEFAULT_DISTANCE_BANDS_KM = [2, 5, 10, 25, 50, 100] as const;
export const DEFAULT_SCARCITY_THRESHOLD = 5;

/** One ranked candidate as the discovery query returns it (rule 12 already applied). */
export interface DeckCandidate {
  userId: string;
  /** In a live Spotlight rotation. */
  spotlight: boolean;
  /** Catalogue option keys the viewer and the candidate share; their count is the score. */
  sharedSpecs: readonly string[];
  lastActiveAt: string | null;
  /** From coarse points only (rule 15); null when either point is missing. */
  distanceKm: number | null;
}

const time = (value: string | null) => (value ? Date.parse(value) : Number.NEGATIVE_INFINITY);

/**
 * Rule 13's order: Spotlight first, then the shared-spec score, then recently active, then
 * distance (missing last); the member id breaks ties so the order is stable.
 */
export const rankCandidates = <T extends DeckCandidate>(candidates: readonly T[]): T[] =>
  [...candidates].sort(
    (a, b) =>
      Number(b.spotlight) - Number(a.spotlight) ||
      b.sharedSpecs.length - a.sharedSpecs.length ||
      time(b.lastActiveAt) - time(a.lastActiveAt) ||
      (a.distanceKm ?? Number.POSITIVE_INFINITY) - (b.distanceKm ?? Number.POSITIVE_INFINITY) ||
      a.userId.localeCompare(b.userId),
  );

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
