import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0373_media_object_deletions.sql and its roles.sql lines (P-1394, TRX-1169): the
// list of storage objects to delete after their row's transaction. RLS forced with no policy; the
// admin API reads, adds and removes rows, the worker reads, counts attempts and removes them, the
// member API reaches nothing; the bucket and source lists and one row per object hold. Every write
// runs in an owner transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL, api: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

/** The SQLSTATE `body` fails with inside a savepoint, or 'none'. */
const refusal = async (tx: postgres.TransactionSql, body: () => Promise<unknown>) => {
  await tx`SAVEPOINT refusal`;
  try {
    await body();
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT refusal`;
    return (error as { code?: string }).code ?? 'unknown';
  }
  await tx`RELEASE SAVEPOINT refusal`;
  return 'none';
};

describe.skipIf(!ready)('0373 · media_object_deletions', () => {
  test('RLS forced, no policy; admin API reads, adds, removes; worker reads, counts, removes', async () => {
    const [table] = await owner<{ rls: boolean; forced: boolean; policies: number }[]>`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies
        FROM pg_class c WHERE c.oid = 'media_object_deletions'::regclass`;
    expect(table).toEqual({ rls: true, forced: true, policies: 0 });
    const grants = await owner`
      SELECT r AS role,
             has_table_privilege(r, 'media_object_deletions', 'SELECT') AS reads,
             has_table_privilege(r, 'media_object_deletions', 'INSERT') AS adds,
             has_table_privilege(r, 'media_object_deletions', 'UPDATE') AS updates,
             has_table_privilege(r, 'media_object_deletions', 'DELETE') AS removes
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) r ORDER BY r`;
    expect([...grants]).toEqual([
      { role: 'app_admin_api', reads: true, adds: true, updates: false, removes: true },
      { role: 'app_api', reads: false, adds: false, updates: false, removes: false },
      // P-1393 (0375): the worker's purges list their own objects (change-set-0375.test.ts).
      { role: 'app_worker', reads: true, adds: true, updates: true, removes: true },
    ]);
  });

  test('bucket and source lists, one row per object, attempts never below zero; defaults', async () => {
    const key = `cms/${crypto.randomUUID()}/story-photo-1.jpg`;
    try {
      await owner.begin(async (tx) => {
        const [row] = await tx<{ attempts: number; fresh: boolean; last: Date | null }[]>`
          INSERT INTO media_object_deletions (bucket, storage_key, source)
          VALUES ('quarantine', ${key}, 'story_photo_unpromote')
          RETURNING attempts, requested_at > now() - interval '1 minute' AS fresh,
                    last_attempt_at AS last`;
        expect(row).toEqual({ attempts: 0, fresh: true, last: null });
        // Control: the same key in another bucket is another object.
        expect(
          await refusal(
            tx,
            () =>
              tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
               VALUES ('variants', ${key}, 'story_photo_unpromote')`,
          ),
        ).toBe('none');
        expect(
          await refusal(
            tx,
            () =>
              tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
               VALUES ('quarantine', ${key}, 'story_photo_unpromote')`,
          ),
        ).toBe('23505');
        expect(
          await refusal(
            tx,
            () =>
              tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
               VALUES ('exports', ${`${key}.x`}, 'story_photo_unpromote')`,
          ),
        ).toBe('23514');
        expect(
          await refusal(
            tx,
            () =>
              tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
               VALUES ('quarantine', ${`${key}.y`}, 'something_else')`,
          ),
        ).toBe('23514');
        expect(
          await refusal(
            tx,
            () =>
              tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
               VALUES ('quarantine', '', 'story_photo_unpromote')`,
          ),
        ).toBe('23514');
        expect(
          await refusal(
            tx,
            () => tx`UPDATE media_object_deletions SET attempts = -1 WHERE storage_key = ${key}`,
          ),
        ).toBe('23514');
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  });
});
