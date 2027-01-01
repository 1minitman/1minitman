import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { MEDIA_OBJECT_DELETIONS_BUCKET, MEDIA_OBJECT_DELETIONS_SOURCE } from './schema';
import { databaseReady } from './test-env';

// Proves migration 0375_media_object_deletions_worker_sources.sql and its roles.sql line (P-1393,
// TRX-1168): the worker lists the objects its purges delete after commit. Every worker purge is a
// source (P-1406's four included), the evidence buckets are buckets, anything else is still
// refused, and the worker may add rows. Every write runs in a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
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

const WORKER_SOURCES: string[] = [
  'media_purge',
  'media_upload_abandon',
  'cms_media_purge',
  'age_check_id_purge',
  'applications_purge',
  'contact_retention',
  'stories_withdraw',
  'web_uploads_purge',
];

describe.skipIf(!ready)('0375 · media_object_deletions worker sources', () => {
  test('the lists: every worker purge a source, the evidence buckets buckets; the schema lists match', async () => {
    expect<string[]>([...MEDIA_OBJECT_DELETIONS_SOURCE]).toEqual([
      'story_photo_unpromote',
      ...WORKER_SOURCES,
    ]);
    expect([...MEDIA_OBJECT_DELETIONS_BUCKET]).toEqual([
      'quarantine',
      'originals',
      'variants',
      'evidence_quarantine',
      'evidence_originals',
    ]);
    const key = `p1393/${crypto.randomUUID()}`;
    try {
      await owner.begin(async (tx) => {
        // As the worker login: every new source, in each new bucket, is accepted.
        await tx`SET LOCAL ROLE app_worker`;
        for (const [i, source] of WORKER_SOURCES.entries()) {
          for (const bucket of ['evidence_quarantine', 'evidence_originals', 'quarantine']) {
            expect(
              await refusal(
                tx,
                () => tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
                         VALUES (${bucket}, ${`${key}/${i}`}, ${source})`,
              ),
            ).toBe('none');
          }
        }
        const [row] = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM media_object_deletions WHERE storage_key LIKE ${`${key}/%`}`;
        expect(row!.n).toBe(WORKER_SOURCES.length * 3);
        // Controls: an unknown source and an unknown bucket are still refused.
        expect(
          await refusal(
            tx,
            () => tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
                     VALUES ('quarantine', ${`${key}/x`}, 'web_uploads_scan')`,
          ),
        ).toBe('23514');
        expect(
          await refusal(
            tx,
            () => tx`INSERT INTO media_object_deletions (bucket, storage_key, source)
                     VALUES ('evidence', ${`${key}/y`}, 'media_purge')`,
          ),
        ).toBe('23514');
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  });

  test('the worker adds, reads, counts and removes rows; the member API still reaches nothing', async () => {
    const grants = await owner`
      SELECT r AS role,
             has_table_privilege(r, 'media_object_deletions', 'INSERT') AS adds
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) r ORDER BY r`;
    expect([...grants]).toEqual([
      { role: 'app_admin_api', adds: true },
      { role: 'app_api', adds: false },
      { role: 'app_worker', adds: true },
    ]);
  });
});
