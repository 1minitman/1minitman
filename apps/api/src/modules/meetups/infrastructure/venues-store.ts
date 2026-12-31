import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { createCursorCodec } from '../../../platform/pagination';
import type { VenuesCodecs } from '../application/venues';
import type {
  Position,
  VenueListFilter,
  VenueRow,
  VenuesReader,
} from '../application/venues-ports';
import { containsPattern, distanceKey } from '../domain/venues';

// The venues search on PostgreSQL (MOD-13-API-02, P-0549; TRX-334). `venues` has no row security
// (curated public places, no member data), so plain queries reach its indexes as app_api
// (`venues-store.integration.test.ts` proves the plans):
//   near    idx_venues_loc  GiST (location) WHERE is_active: KNN order, then id within a distance
//   browse  idx_venues_city (city_id, category) WHERE is_active
//   search  idx_venues_name_trgm  GIN (name gin_trgm_ops) WHERE is_active: `name ILIKE '%q%'`
//           (0361, P-1350; GAP-MOD13-15)
// Each runs in the member's transaction; the caller's own profile (row security applies) gives
// the city and the location, which stays in the database.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

/** One cursor codec per mode: a cursor from one mode is refused by another (422). */
export const venuesCodecs = (): VenuesCodecs => ({
  near: createCursorCodec({ list: 'member.venues.near', sort: 'distance:asc', kind: 'numeric' }),
  search: createCursorCodec({ list: 'member.venues.search', sort: 'name:asc', kind: 'text' }),
  browse: createCursorCodec({ list: 'member.venues.browse', sort: 'name:asc', kind: 'text' }),
});

interface Raw {
  id: string;
  name: string;
  area: string | null;
  category: string;
  busy_hours_note: string | null;
  latitude: number;
  longitude: number;
  distance_m: number | null;
  sort_key: string;
}

const toRow = (raw: Raw): VenueRow => ({
  id: raw.id,
  name: raw.name,
  area: raw.area,
  category: raw.category,
  busyHoursNote: raw.busy_hours_note,
  latitude: Number(raw.latitude),
  longitude: Number(raw.longitude),
  distanceM: raw.distance_m === null ? null : Number(raw.distance_m),
  sortKey: raw.distance_m === null ? raw.sort_key : distanceKey(raw.sort_key),
});

const COLUMNS = sql`v.id::text AS id, v.name, v.area, v.category, v.busy_hours_note,
  ST_Y(v.location::geometry) AS latitude, ST_X(v.location::geometry) AS longitude`;

const narrow = (filter: VenueListFilter): SQL => sql`
  ${filter.category === undefined ? sql`` : sql`AND v.category = ${filter.category}`}
  ${filter.q === undefined ? sql`` : sql`AND v.name ILIKE ${containsPattern(filter.q)}`}`;

/** The caller's stored location, as a one-time value of the statement (an InitPlan). */
const here = (memberId: string) =>
  sql`(SELECT p.location FROM profiles p WHERE p.user_id = ${memberId}::uuid)`;

/** Past the cursor's position: a greater distance, or the same distance and a greater id. */
const pastDistance = (distance: SQL, after: Position | undefined): SQL =>
  after
    ? sql`AND (${distance} > ${after.key}::float8
               OR (${distance} = ${after.key}::float8 AND v.id > ${after.id}::uuid))`
    : sql``;

/**
 * `near`, step 1: the next rows by KNN on idx_venues_loc. The GiST order serves an ORDER BY on
 * the distance alone (with `, v.id` added the planner sorts every active venue instead), so the
 * rows of the last distance reached may be cut short or out of id order; step 2 completes them.
 * Nothing for a caller with no stored location.
 */
export const venuesNearSql = (
  memberId: string,
  filter: VenueListFilter,
  after: Position | undefined,
  limit: number,
): SQL => {
  const distance = sql`(v.location <-> ${here(memberId)})`;
  return sql`
  SELECT ${COLUMNS}, ${distance} AS distance_m, ${distance}::text AS sort_key
    FROM venues v
   WHERE v.is_active AND ${here(memberId)} IS NOT NULL ${narrow(filter)}
     ${pastDistance(distance, after)}
   ORDER BY ${distance}
   LIMIT ${limit}`;
};

/**
 * `near`, step 2: every row at exactly one distance (past the cursor), by id, through
 * idx_venues_loc (ST_DWithin a metre past it, then the exact distance), as #535's walk does.
 */
export const venuesAtDistanceSql = (
  memberId: string,
  filter: VenueListFilter,
  after: Position | undefined,
  key: string,
  limit: number,
): SQL => {
  const distance = sql`(v.location <-> ${here(memberId)})`;
  return sql`
  SELECT ${COLUMNS}, ${distance} AS distance_m, ${distance}::text AS sort_key
    FROM venues v
   WHERE v.is_active ${narrow(filter)}
     AND ST_DWithin(v.location, ${here(memberId)}, ${key}::float8 + 1, false)
     AND ${distance} = ${key}::float8
     ${pastDistance(distance, after)}
   ORDER BY v.id
   LIMIT ${limit}`;
};

/** Exact (distance, id) order: rows nearer than the last distance reached, then that distance's. */
const nearPage = async (
  tx: Tx,
  memberId: string,
  filter: VenueListFilter,
  after: Position | undefined,
  limit: number,
): Promise<Raw[]> => {
  const knn = await rows<Raw>(tx, venuesNearSql(memberId, filter, after, limit));
  if (knn.length < limit) return knn.sort(byDistanceThenId);
  // Every row nearer than the last one's distance came before it in KNN order, so those are
  // complete; the last distance's rows are read again, all of them, by id.
  const last = knn.at(-1)!;
  const nearer = knn.filter((r) => r.sort_key !== last.sort_key).sort(byDistanceThenId);
  const tied = await rows<Raw>(
    tx,
    venuesAtDistanceSql(memberId, filter, after, last.sort_key, limit - nearer.length),
  );
  return [...nearer, ...tied];
};

const byDistanceThenId = (a: Raw, b: Raw) =>
  Number(a.distance_m) - Number(b.distance_m) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** `browse` and `search`: by name (byte order, so the keyset compares as the sort does), then id. */
export const venuesByNameSql = (
  filter: VenueListFilter,
  cityId: number | null,
  after: Position | undefined,
  limit: number,
): SQL => sql`
  SELECT ${COLUMNS}, NULL::float8 AS distance_m, v.name AS sort_key
    FROM venues v
   WHERE v.is_active ${narrow(filter)}
     ${filter.mode === 'browse' && cityId !== null ? sql`AND v.city_id = ${cityId}` : sql``}
     ${
       after
         ? sql`AND (v.name COLLATE "C", v.id) > (${after.key}::text COLLATE "C", ${after.id}::uuid)`
         : sql``
     }
   ORDER BY v.name COLLATE "C", v.id
   LIMIT ${limit}`;

export const postgresVenuesReader = (database: Database): VenuesReader => ({
  list: (memberId, filter, after, limit) =>
    withMemberTx(database, memberId, async (tx) => {
      if (filter.mode === 'near') {
        return (await nearPage(tx, memberId, filter, after, limit)).map(toRow);
      }
      // Browse lists the caller's city; a caller with no city (or no profile) sees every city.
      const [me] =
        filter.mode === 'browse'
          ? await rows<{ city_id: number | null }>(
              tx,
              sql`SELECT city_id FROM profiles WHERE user_id = ${memberId}::uuid`,
            )
          : [];
      const cityId = me?.city_id === null || me?.city_id === undefined ? null : Number(me.city_id);
      return (await rows<Raw>(tx, venuesByNameSql(filter, cityId, after, limit))).map(toRow);
    }),
});
