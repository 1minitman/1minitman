import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0360_venue_name_trgm.sql (P-1350, TRX-1125; GAP-MOD13-15): pg_trgm in the
// default schema and idx_venues_name_trgm, a GIN `gin_trgm_ops` index on venues (name) for active
// venues only, without a pending list (fastupdate off). The file then runs twice more in an owner
// transaction that is rolled back, and changes nothing. The venue search's plan through the
// index, as app_api, is proven in apps/api/src/modules/meetups/venues-store.integration.test.ts.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end({ timeout: 5 }));

const migration = readFileSync(
  new URL('../migrations/0360_venue_name_trgm.sql', import.meta.url),
  'utf8',
);

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let result!: T;
  try {
    await owner.begin(async (tx) => {
      result = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return result;
};

/** What 0360 leaves: the extension, the index and its comment, and the extension's functions. */
const snapshot = async (sql: postgres.Sql | Tx) => {
  const [extension] = await sql<{ schema: string; version: string }[]>`
    SELECT n.nspname AS schema, e.extversion AS version
      FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE e.extname = 'pg_trgm'`;
  const indexes = await sql<{ name: string; definition: string; comment: string | null }[]>`
    SELECT indexname AS name, indexdef AS definition,
           obj_description(format('%I.%I', schemaname, indexname)::regclass, 'pg_class') AS comment
      FROM pg_indexes WHERE tablename = 'venues' ORDER BY indexname`;
  const [functions] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
     WHERE e.extname = 'pg_trgm' AND d.deptype = 'e' AND d.classid = 'pg_proc'::regclass`;
  return {
    extension: extension ? { ...extension } : null,
    indexes: indexes.map((row) => ({ ...row })),
    functions: functions!.n,
  };
};

describe.skipIf(!ready)('0360 · a trigram index for the venue search (P-1350)', () => {
  test('pg_trgm is in the default schema; idx_venues_name_trgm is GIN gin_trgm_ops on active venues', async () => {
    const state = await snapshot(owner);
    expect(state.extension?.schema).toBe('public');
    // Positive control: the extension brought its functions (similarity, the GIN support set).
    expect(state.functions).toBeGreaterThan(10);
    const trgm = state.indexes.find((row) => row.name === 'idx_venues_name_trgm');
    expect(trgm).toEqual({
      name: 'idx_venues_name_trgm',
      definition:
        'CREATE INDEX idx_venues_name_trgm ON public.venues USING gin (name gin_trgm_ops) WITH (fastupdate=off) WHERE is_active',
      comment: expect.stringContaining('GAP-MOD13-15') as unknown as string,
    });
    // 0001's two venue indexes are untouched.
    expect(state.indexes.map((row) => row.name)).toEqual(
      expect.arrayContaining(['idx_venues_city', 'idx_venues_loc', 'idx_venues_name_trgm']),
    );
  });

  test('the index answers a substring match for active venues only (owner, 6,000 analyzed venues, default planner, rolled back)', async () => {
    const out = await rolledBack(async (tx) => {
      const tag = crypto.randomUUID().slice(0, 8);
      const [city] = await tx<{ id: number }[]>`
        INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
        VALUES ('NG', ${`Trgm ${tag}`}, ${`trgm-${tag}`},
                ST_SetSRID(ST_MakePoint(3.4, 6.5), 4326)::geography, 'Africa/Lagos', 'live')
        RETURNING id`;
      const add = (name: string, active: boolean) => tx`
        INSERT INTO venues (name, area, city_id, category, location, is_active)
        VALUES (${name}, 'Test area', ${city!.id}, 'cafe',
                ST_SetSRID(ST_MakePoint(3.4, 6.5), 4326)::geography, ${active})`;
      await tx`
        INSERT INTO venues (name, area, city_id, category, location, is_active)
        SELECT 'Bulk venue ' || md5(${tag} || i), 'Bulk', ${city!.id}, 'cafe',
               ST_SetSRID(ST_MakePoint(3.4, 6.5), 4326)::geography, i % 20 <> 0
          FROM generate_series(1, 6000) AS i`;
      await add(`Mama ${tag} Kitchen`, true);
      await add(`Mama ${tag} shut`, false);
      // Rows written in this transaction are in the index at once (fastupdate off: no pending
      // list), so the default planner prices the trigram bitmap below a sequential scan.
      await tx`ANALYZE venues`;
      const query = `SELECT name FROM venues WHERE is_active AND name ILIKE '%mama ${tag}%'`;
      const plan = (await tx.unsafe(`EXPLAIN ${query}`))
        .map((row) => (row as unknown as Record<string, string>)['QUERY PLAN'])
        .join('\n');
      const names = (await tx.unsafe(query)).map(
        (row) => (row as unknown as { name: string }).name,
      );
      return { plan, names, tag };
    });
    expect(out.plan).toContain('idx_venues_name_trgm');
    expect(out.plan).toMatch(/Index Cond: \(name ~~\* '%mama [0-9a-f]{8}%'::text\)/);
    expect(out.names).toEqual([`Mama ${out.tag} Kitchen`]);
  });

  test('running the file twice more changes nothing (rolled back)', async () => {
    const before = await snapshot(owner);
    const after = await rolledBack(async (tx) => {
      await tx.unsafe(migration);
      const once = await snapshot(tx);
      await tx.unsafe(migration);
      return { once, twice: await snapshot(tx) };
    });
    expect(after.once).toEqual(before);
    expect(after.twice).toEqual(before);
  });
});
