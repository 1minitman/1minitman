// Venues search (MOD-13-API-02, P-0549; MOD-13 plan EV2, rule 1; TRX-334).

/** A page of venues: 20, as Groups' (api-coordinator, 15 Dec 2026). */
export const VENUES_PAGE_SIZE = 20;
/**
 * P-1007 (TRX-783): the default page is admin-managed within the contract's `limit` bounds
 * (1..100); a client's `limit` still wins. The constant is the fallback.
 */
export const VENUES_PAGE_SETTINGS = {
  'meetup.venues_page_size': { fallback: VENUES_PAGE_SIZE, min: 1, max: 100 },
} as const;

/**
 * How `GET /v1/venues` reads, by the query (active venues only, rule 1; `category` narrows each):
 *   near    nearest first from the caller's stored location   (idx_venues_loc, GiST)
 *   search  names containing `q`, by name                      (idx_venues_name_trgm, GIN)
 *   browse  the caller's city, by name; every city without one (idx_venues_city)
 * `q` also narrows `near`.
 */
export type VenueListMode = 'near' | 'search' | 'browse';

export interface VenuesQuery {
  q?: string | undefined;
  category?: string | undefined;
  near?: boolean | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export const venueModeOf = (query: VenuesQuery): VenueListMode => {
  if (query.near) return 'near';
  if (query.q) return 'search';
  return 'browse';
};

/** Distance in whole kilometres (the P-0548 contract: `distance_km` is an integer). */
export const wholeKilometres = (metres: number): number => Math.round(metres / 1000);

/** `q` as an ILIKE pattern that matches it literally anywhere in the name. */
export const containsPattern = (q: string): string => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * A float8 distance as a keyset key. PostgreSQL prints the shortest exact form, which uses an
 * exponent below 1e-4; the cursor's numeric key takes plain digits only (at most 100 decimals),
 * and 100 decimals carry at least 17 significant digits down to 1e-83, so the double reads back
 * the same as float8.
 */
export const distanceKey = (text: string): string =>
  /e/i.test(text) ? Number(text).toFixed(100) : text;
