import type { CursorCodec } from '../../../platform/pagination';
import {
  VENUES_PAGE_SIZE,
  venueModeOf,
  wholeKilometres,
  type VenueListMode,
  type VenuesQuery,
} from '../domain/venues';
import type { VenueRow, VenuesReader } from './venues-ports';

// `GET /v1/venues` (MOD-13-API-02, P-0549; EV2, rule 1; TRX-334). Venues carry no row security
// and no member data: every member reads the same active, public places. The caller's stored
// location orders `near` inside the reader and never leaves the database (GAP-MOD13-03).

export type VenuesCodecs = Record<VenueListMode, CursorCodec>;

export interface VenuesSearchDeps {
  reader: VenuesReader;
  codecs: VenuesCodecs;
  /** `meetup.venues_page_size`, read per request (P-1007); else VENUES_PAGE_SIZE. */
  pageSize?: () => number;
}

export const venueView = (row: VenueRow) => ({
  id: row.id,
  name: row.name,
  area: row.area,
  category: row.category,
  busy_hours_note: row.busyHoursNote,
  location: { latitude: row.latitude, longitude: row.longitude },
  distance_km: row.distanceM === null ? null : wholeKilometres(row.distanceM),
});

export const createVenuesSearch = (deps: VenuesSearchDeps) => {
  const search = async (memberId: string, query: VenuesQuery) => {
    const mode = venueModeOf(query);
    const codec = deps.codecs[mode];
    const at = codec.decode(query.cursor);
    // The contract bounds `limit` (1 to 100); `meetup.venues_page_size` when it is not given.
    const size = query.limit ?? deps.pageSize?.() ?? VENUES_PAGE_SIZE;
    const rows = await deps.reader.list(
      memberId,
      { mode, q: query.q, category: query.category },
      at ? { key: at.key, id: at.id } : undefined,
      size + 1,
    );
    const page = rows.slice(0, size);
    const last = page.at(-1);
    return {
      items: page.map(venueView),
      next_cursor:
        rows.length > size && last
          ? codec.encode({ key: last.sortKey, id: last.id, toward: 'next' })
          : null,
    };
  };

  return { search };
};

export type VenuesSearch = ReturnType<typeof createVenuesSearch>;
