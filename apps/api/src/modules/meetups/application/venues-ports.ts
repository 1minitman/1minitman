import type { VenueListMode } from '../domain/venues';

export interface Position {
  key: string;
  id: string;
}

export interface VenueRow {
  id: string;
  name: string;
  area: string | null;
  category: string;
  busyHoursNote: string | null;
  latitude: number;
  longitude: number;
  /** Metres, only in `near`. */
  distanceM: number | null;
  /** The keyset key of this row in its mode. */
  sortKey: string;
}

export interface VenueListFilter {
  mode: VenueListMode;
  q?: string | undefined;
  category?: string | undefined;
}

/**
 * Active venues only (rule 1). The caller's city and stored location are read from their own
 * profile inside the reader, never taken from the request (GAP-MOD13-03).
 */
export interface VenuesReader {
  list(
    memberId: string,
    filter: VenueListFilter,
    after: Position | undefined,
    limit: number,
  ): Promise<VenueRow[]>;
}
