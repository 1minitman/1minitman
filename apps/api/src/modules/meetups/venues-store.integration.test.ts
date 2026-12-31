import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type { Position, VenueListFilter, VenueRow } from './application/venues-ports';
import { createVenuesSearch, postgresVenuesReader, venuesCodecs } from './index';
import { venuesAtDistanceSql, venuesByNameSql, venuesNearSql } from './infrastructure/venues-store';

// MOD-13-API-02 (P-0549; EV2, rule 1; TRX-334) on PostgreSQL through the member login. Active
// venues only, the caller's city for browse (every city without one), names containing `q`
// literally, nearest first from the caller's stored location (nothing without one), keyset pages
// that neither skip nor repeat (equal names and equal distances included), and each mode's plan
// on 4,000 analyzed venues with the default planner: `venues` has no row security, so app_api's
// KNN order reaches idx_venues_loc (the #535 heads-up), and `q` reaches 0361's trigram index
// (P-1350; GAP-MOD13-15), with a control that drops it in a rolled-back transaction. Fixtures go in through the owner in this
// run's own cities, at a random spot far from other suites' data, and are deleted in afterAll.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const LAT = -(40 + Math.random() * 5);
const LON = -(120 + Math.random() * 5);

describe.skipIf(!memberUrl || !ownerUrl)('the venue search on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  const cities: number[] = [];
  let n = 0;
  const search = () =>
    createVenuesSearch({ reader: postgresVenuesReader(database), codecs: venuesCodecs() });

  const city = async () => {
    const [row] = await owner<{ id: number }[]>`
      INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
      VALUES ('NG', ${`Venues ${run} ${cities.length}`}, ${`venues-${run}-${cities.length}`},
              ST_SetSRID(ST_MakePoint(${LON}, ${LAT}), 4326)::geography, 'Africa/Lagos', 'live')
      RETURNING id`;
    cities.push(row!.id);
    return row!.id;
  };
  /** A point `km` east of the run's spot. */
  const point = (km: number) =>
    owner`ST_SetSRID(ST_MakePoint(${LON + km / (111.32 * Math.cos((LAT * Math.PI) / 180))}, ${LAT}), 4326)::geography`;
  const member = async (cityId: number | null, km: number | null = 0) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`ven.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    const id = row!.id;
    users.push(id);
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id,
                            location)
      VALUES (${id}, ${`Ve${n}x`}, current_date - interval '30 years', 'woman', 'men', 'long_term',
              ${cityId}, ${km === null ? null : point(km)})`;
    return id;
  };
  const venue = async (options: {
    city: number;
    name: string;
    km?: number;
    category?: string;
    active?: boolean;
    id?: string;
  }) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO venues (id, name, area, city_id, category, location, is_active)
      VALUES (${options.id ?? crypto.randomUUID()}::uuid, ${options.name}, 'Test area',
              ${options.city}, ${options.category ?? 'cafe'}, ${point(options.km ?? 1)},
              ${options.active ?? true})
      RETURNING id::text AS id`;
    return row!.id;
  };
  /** Every page of one query, following next_cursor. */
  const walk = async (memberId: string, query: Record<string, unknown>) => {
    const seen: { id: string; name: string; distance_km: number | null }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const res = await search().search(memberId, { ...query, ...(cursor ? { cursor } : {}) });
      seen.push(...res.items);
      if (!res.next_cursor) return seen;
      cursor = res.next_cursor;
    }
    throw new Error('more than 50 pages');
  };

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (cities.length > 0) await owner`DELETE FROM venues WHERE city_id = ANY(${cities})`;
    if (users.length > 0) {
      await owner`DELETE FROM profiles WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (cities.length > 0) await owner`DELETE FROM cities WHERE id = ANY(${cities})`;
    await owner.end();
    await database.close();
  });

  test('browse: active venues of the caller’s city by name, every page once; a caller with no city sees every city', async () => {
    const home = await city();
    const away = await city();
    const me = await member(home);
    const nowhere = await member(null);
    // Equal names on purpose: id orders them, so a page boundary between them neither skips nor
    // repeats.
    const names = ['Bravo', 'alpha', 'Charlie', 'Bravo', 'Delta', 'Bravo', 'Echo'];
    const ids: string[] = [];
    for (const name of names) ids.push(await venue({ city: home, name: `${name} ${run}` }));
    await venue({ city: home, name: `Closed ${run}`, active: false });
    const there = await venue({ city: away, name: `Away ${run}` });
    await venue({ city: home, name: `Gallery ${run}`, category: 'gallery' });

    const mine = await walk(me, { category: 'cafe', limit: 2 });
    const expected = names
      .map((name, i) => ({ name: `${name} ${run}`, id: ids[i]! }))
      .sort((a, b) =>
        a.name === b.name
          ? a.id < b.id
            ? -1
            : 1
          : Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
      );
    expect(mine.map((v) => v.id)).toEqual(expected.map((v) => v.id));
    expect(mine.every((v) => v.distance_km === null)).toBe(true);

    const everywhere = (await walk(nowhere, { category: 'cafe', limit: 100 })).map((v) => v.id);
    expect([everywhere.includes(there), everywhere.includes(ids[0]!)]).toEqual([true, true]);
    // The other category and the inactive venue are in no list.
    const all = (await walk(me, { limit: 100 })).map((v) => v.name);
    expect([all.includes(`Gallery ${run}`), all.includes(`Closed ${run}`)]).toEqual([true, false]);
  });

  test('search: names containing q in any city, any case, literally; never an inactive venue', async () => {
    const home = await city();
    const other = await city();
    const me = await member(home);
    const a = await venue({ city: home, name: `Mama ${run} Kitchen` });
    const b = await venue({ city: other, name: `MAMA ${run.toUpperCase()} grill` });
    await venue({ city: home, name: `Mama ${run} shut`, active: false });
    const pct = await venue({ city: home, name: `Half ${run} 50% off` });
    await venue({ city: home, name: `Half ${run} 50x off` });
    const found = (await walk(me, { q: `mama ${run}`, limit: 1 })).map((v) => v.id).sort();
    expect(found).toEqual([a, b].sort());
    const literal = (await walk(me, { q: `${run} 50%`, limit: 10 })).map((v) => v.id);
    expect(literal).toEqual([pct]);
  });

  test('near: nearest first in whole kilometres, equal distances paged by id; nothing without a stored location', async () => {
    const home = await city();
    const me = await member(home, 0);
    const lost = await member(home, null);
    const kms = [3.2, 0.4, 7.9, 3.2, 3.2, 12.6];
    const ids: string[] = [];
    for (const [i, km] of kms.entries()) {
      ids.push(await venue({ city: home, name: `Near ${run} ${i}`, km }));
    }
    await venue({ city: home, name: `Near ${run} shut`, km: 0.1, active: false });
    const page = await walk(me, { near: true, q: `Near ${run}`, limit: 1 });
    const ties = [ids[0]!, ids[3]!, ids[4]!].sort();
    expect(page.map((v) => v.id)).toEqual([ids[1]!, ...ties, ids[2]!, ids[5]!]);
    expect(page.map((v) => v.distance_km)).toEqual([0, 3, 3, 3, 8, 13]);
    expect(await walk(lost, { near: true, q: `Near ${run}` })).toEqual([]);
  });

  test('near: a tie wider than a page, ids against the insert order, is read whole and in id order across pages', async () => {
    const home = await city();
    const me = await member(home, 0);
    // Seven venues at one point, inserted in falling id order, so the heap (and the KNN scan) meets
    // them largest id first: a page of 3 must still be the 3 smallest ids, then the next 3, then 1.
    const hex = run.replace(/[^0-9a-f]/g, '0');
    const ids = [7, 6, 5, 4, 3, 2, 1].map((k) => `0190a5a0-0000-7000-8000-${hex}000${k}`);
    for (const id of ids)
      await venue({ city: home, name: `Tie ${run} ${id.slice(-1)}`, km: 2, id });
    await venue({ city: home, name: `Tie ${run} near`, km: 1 });
    await venue({ city: home, name: `Tie ${run} far`, km: 3 });
    const pages: string[][] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 6; i += 1) {
      const res = await search().search(me, {
        near: true,
        q: `Tie ${run}`,
        limit: 3,
        ...(cursor ? { cursor } : {}),
      });
      pages.push(res.items.map((v) => v.name.split(' ').at(-1)!));
      if (!res.next_cursor) break;
      cursor = res.next_cursor;
    }
    expect(pages).toEqual([
      ['near', '1', '2'],
      ['3', '4', '5'],
      ['6', '7', 'far'],
    ]);
  });

  test('a page is 20 by default: 21 venues give 20 and a cursor, then 1 and none', async () => {
    const home = await city();
    const me = await member(home);
    for (let i = 0; i < 21; i += 1) {
      await venue({ city: home, name: `Page ${run} ${String(i).padStart(2, '0')}` });
    }
    const first = await search().search(me, {});
    const second = await search().search(me, { cursor: first.next_cursor! });
    expect([
      first.items.length,
      first.next_cursor === null,
      second.items.length,
      second.next_cursor,
    ]).toEqual([20, false, 1, null]);
    expect(second.items[0]!.name).toBe(`Page ${run} 20`);
  });

  test('each mode reads its 0001 index as app_api (EXPLAIN on 4,000 analyzed venues, the default planner)', async () => {
    const towns: number[] = [];
    for (let i = 0; i < 8; i += 1) towns.push(await city());
    const me = await member(towns[0]!, 0);
    await owner`
      INSERT INTO venues (name, area, city_id, category, location, is_active)
      SELECT 'Bulk venue ' || to_hex(i), 'Bulk', (${`{${towns.join(',')}}`}::int[])[1 + i % 8],
             (ARRAY['cafe','restaurant','gallery','park','mall','culture','other_public'])[1 + i % 7],
             ST_SetSRID(ST_MakePoint(${LON} + (i % 97) * 0.01, ${LAT} + (i % 89) * 0.01), 4326)::geography,
             i % 20 <> 0
        FROM generate_series(1, 4000) AS i`;
    await owner`ANALYZE venues`;
    await owner`ANALYZE profiles`;

    const plan = (query: SQL) =>
      withMemberTx(database, me, async (tx) => {
        const lines = (await tx.execute(sql`EXPLAIN ${query}`)) as unknown as {
          'QUERY PLAN': string;
        }[];
        return lines.map((line) => line['QUERY PLAN']).join('\n');
      });
    const after = (key: string): Position => ({ key, id: '0190a5a0-0000-7000-8000-000000000000' });
    const near: VenueListFilter = { mode: 'near' };
    const browse: VenueListFilter = { mode: 'browse', category: 'park' };
    const plans = {
      near: [
        await plan(venuesNearSql(me, near, undefined, 21)),
        await plan(venuesNearSql(me, near, after('1500.25'), 21)),
        await plan(venuesNearSql(me, { mode: 'near', category: 'cafe' }, undefined, 21)),
        // Step 2: one distance's rows by id.
        await plan(venuesAtDistanceSql(me, near, undefined, '1500.25', 21)),
        await plan(venuesAtDistanceSql(me, near, after('1500.25'), '1500.25', 21)),
      ],
      browse: [
        await plan(venuesByNameSql(browse, towns[0]!, undefined, 21)),
        await plan(venuesByNameSql(browse, towns[0]!, after('Bulk venue 7f'), 21)),
      ],
    };
    expect({
      near: plans.near.every((text) => text.includes('idx_venues_loc')),
      browse: plans.browse.every((text) => text.includes('idx_venues_city')),
      plans,
    }).toMatchObject({ near: true, browse: true });
  });

  test('search reads idx_venues_name_trgm as app_api (0361, GAP-MOD13-15); with the index dropped it cannot', async () => {
    const town = await city();
    const me = await member(town, 0);
    // 6,000 venues: past about 3,000 the default planner prices the trigram bitmap below a
    // sequential scan for one rare match, with this test run on its own or after the others.
    await owner`
      INSERT INTO venues (name, area, city_id, category, location, is_active)
      SELECT 'Trgm venue ' || md5(${run} || i), 'Bulk', ${town}, 'cafe',
             ST_SetSRID(ST_MakePoint(${LON} + (i % 97) * 0.01, ${LAT} + (i % 89) * 0.01), 4326)::geography,
             i % 20 <> 0
        FROM generate_series(1, 6000) AS i`;
    const target = await venue({ city: town, name: `Mama Zebra ${run} Kitchen` });
    await venue({ city: town, name: `Mama Zebra ${run} shut`, active: false });
    await owner`ANALYZE venues`;
    // The store's own search statement, as GET /v1/venues?q=zebra <run> builds it.
    const query = venuesByNameSql({ mode: 'search', q: `zebra ${run}` }, null, undefined, 21);
    const explain = (lines: Record<string, string>[]) =>
      lines.map((line) => line['QUERY PLAN']).join('\n');

    // As the app reads: the member login (app_api), app.user_id set, the default planner.
    const live = await withMemberTx(database, me, async (tx) => ({
      plan: explain(
        (await tx.execute(sql`EXPLAIN ${query}`)) as unknown as Record<string, string>[],
      ),
      found: ((await tx.execute(query)) as unknown as { id: string }[]).map((row) => row.id),
    }));

    // Control: the same statement as app_api with the index dropped, in a rolled-back owner
    // transaction, so this test fails without 0361's index.
    const { sql: text, params } = new PgDialect().sqlToQuery(sql`EXPLAIN ${query}`);
    let dropped = '';
    await owner
      .begin(async (tx) => {
        await tx`DROP INDEX IF EXISTS idx_venues_name_trgm`;
        await tx`SET LOCAL ROLE app_api`;
        await tx`SELECT set_config('app.user_id', ${me}, true)`;
        dropped = explain(
          (await tx.unsafe(text, params as postgres.ParameterOrJSON<never>[])) as unknown as Record<
            string,
            string
          >[],
        );
        throw new Error('rollback');
      })
      .catch((error: unknown) => {
        if ((error as Error).message !== 'rollback') throw error;
      });
    const indexCond = /Index Cond: \(name ~~\* /;
    expect({
      live: live.plan.includes('idx_venues_name_trgm') && indexCond.test(live.plan),
      found: live.found,
      dropped: dropped.includes('idx_venues_name_trgm') || indexCond.test(dropped),
      plans: { live: live.plan, dropped },
    }).toMatchObject({ live: true, found: [target], dropped: false });
  });

  test('the reader is the member’s own transaction: the rows carry no member data and the view has none', async () => {
    const home = await city();
    const me = await member(home, 0);
    const id = await venue({ city: home, name: `View ${run}`, km: 2 });
    const rows: VenueRow[] = await postgresVenuesReader(database).list(
      me,
      { mode: 'near', q: `View ${run}` },
      undefined,
      5,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, name: `View ${run}`, category: 'cafe', area: 'Test area' });
    expect(rows[0]!.distanceM).toBeGreaterThan(1900);
    expect(rows[0]!.distanceM).toBeLessThan(2100);
    expect(rows[0]!.latitude).toBeCloseTo(LAT, 6);
  });
});
