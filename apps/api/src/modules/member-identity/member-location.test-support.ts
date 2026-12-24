import { createDatabase, type Database } from '@1minitman/db';
import { TEST_ADMIN_AREA_PREFIX, TEST_COUNTRY_CODES } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { postgresSetupStore } from './infrastructure/member-setup-store';

// P-0952 (TRX-727; coordinator, 24 Dec 2026): a member's country, in the integration tests that
// prove country scoping, is set the way a real member's is: through the location write
// (`saveLocation`, behind PUT /v1/me/location), not by inserting users.country. Before P-0949 those
// fixtures set users.country directly, so every scope was proven against a value no real member
// had, and nothing failed while the writer was missing (GAP-MOD03-116).
//
// A test asks for a country. The member is placed in the fixture's own city when that city is in
// the country (so a city scope keeps its city), and otherwise in a placement city for the country:
// not a market (market_status null, so neither the website nor discovery lists it).
// - A seeded country's placement city is created once and kept; its admin area starts
//   TEST_ADMIN_AREA_PREFIX, so the seeds test leaves it out.
// - A country with no `countries` row must be a reserved test code (TEST_COUNTRY_CODES, QM–QZ);
//   the helper adds the country and its city, and `endPlacementForTest` removes both once nothing
//   refers to them. Each test file uses codes no other file uses, so files never share one.

const TEST_CITY = 'P-0952 placement';

let member: Database | undefined;
let owner: postgres.Sql | undefined;
const cityOf = new Map<string, number>();
const addedCountries = new Set<string>();
const addedCities = new Set<number>();

const connections = () => {
  member ??= createDatabase({
    url: process.env.DATABASE_URL ?? '',
    surface: 'member',
    appEnv: 'local',
    max: 1,
  });
  owner ??= postgres(process.env.DATABASE_MIGRATION_URL ?? '', { max: 1 });
  return { member, owner };
};

/** The country's placement city: found, or created (with a test country's row when missing). */
const placementCity = async (sqlOwner: postgres.Sql, country: string): Promise<number> => {
  const known = cityOf.get(country);
  if (known !== undefined) return known;
  const [exists] = await sqlOwner<{ iso2: string }[]>`
    SELECT iso2::text AS iso2 FROM countries WHERE iso2 = ${country}`;
  if (!exists) {
    if (!TEST_COUNTRY_CODES.includes(country)) {
      throw new Error(
        `placeMemberForTest: ${country} has no countries row; use a seeded country or a test code (TEST_COUNTRY_CODES)`,
      );
    }
    await sqlOwner`
      INSERT INTO countries (iso2, name_key, dial_code)
      VALUES (${country}, ${`country.${country.toLowerCase()}`}, '+999')`;
    addedCountries.add(country);
  }
  const ascii = `${TEST_CITY} ${country}`;
  const [found] = await sqlOwner<{ id: number }[]>`
    SELECT id FROM cities WHERE country = ${country} AND ascii_name = ${ascii} ORDER BY id LIMIT 1`;
  let id = found?.id;
  if (id === undefined) {
    const [made] = await sqlOwner<{ id: number }[]>`
      INSERT INTO cities (country, name, ascii_name, admin_area, centroid, timezone)
      VALUES (${country}, ${ascii}, ${ascii}, ${`${TEST_ADMIN_AREA_PREFIX}p0952`},
              ST_SetSRID(ST_MakePoint(0, 0), 4326)::geography, 'UTC')
      RETURNING id`;
    id = made!.id;
    if (addedCountries.has(country)) addedCities.add(id);
  }
  cityOf.set(country, id);
  return id;
};

/**
 * Places the member in `country` through the location write, so `users.country` and the profile's
 * city and country are set as a real member's are. Runs after the fixture's own transaction has
 * committed (the users row must exist). With `cityId` in that country, the member is placed there;
 * otherwise in the country's placement city. With `point`, the write is a GPS one (C6 by GPS) at
 * that point; otherwise it is "Enter my city instead". A null country places no one.
 */
export const placeMemberForTest = async (
  memberId: string,
  country: string | null,
  cityId?: number | null,
  point?: { latitude: number; longitude: number },
): Promise<void> => {
  if (country === null) return;
  const { member: db, owner: sqlOwner } = connections();
  let target: number | undefined;
  if (cityId != null) {
    const [own] = await sqlOwner<{ country: string }[]>`
      SELECT country::text AS country FROM cities WHERE id = ${cityId}`;
    if (own?.country === country) target = cityId;
  }
  target ??= await placementCity(sqlOwner, country);
  await postgresSetupStore(db).inTransaction(memberId, async (tx) => {
    const city = await tx.cityById(target);
    if (!city) throw new Error(`placeMemberForTest: city ${target} is gone`);
    await tx.saveLocation(
      point
        ? { source: 'gps', point, preciseOk: false, city }
        : { source: 'city', point: null, preciseOk: false, city },
    );
  });
};

/**
 * Closes the helper's connections and removes the test countries (and their cities) it added,
 * once no row refers to them. Call it last in the test file's afterAll, after its members are gone.
 */
export const endPlacementForTest = async (): Promise<void> => {
  // A row another table still refers to (a kept member, a case) stays: removal is best effort, and
  // written without callbacks so the helper's own lines and functions are all run (coverage floor).
  if (owner) {
    for (const id of addedCities) {
      try {
        await owner`
          DELETE FROM cities c WHERE c.id = ${id}
             AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.city_id = c.id)`;
      } catch {
        // still referenced; left for the next run of the same file, which finds and reuses it
      }
    }
    for (const iso2 of addedCountries) {
      try {
        await owner`
          DELETE FROM countries k WHERE k.iso2 = ${iso2}
             AND NOT EXISTS (SELECT 1 FROM cities c WHERE c.country = k.iso2)
             AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.country = k.iso2)
             AND NOT EXISTS (SELECT 1 FROM users u WHERE u.country = k.iso2)`;
      } catch {
        // still referenced, as above
      }
    }
  }
  await Promise.all([member?.close(), owner?.end()]);
  member = undefined;
  owner = undefined;
  cityOf.clear();
  addedCountries.clear();
  addedCities.clear();
};
