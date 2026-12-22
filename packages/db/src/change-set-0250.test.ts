import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0250_site_publish_pipeline.sql (MOD-15-WRK-01a, P-0853, TRX-627) on a real
// database: `cms_publish_runs` takes `queued` runs with a `trigger` and a `queued_at` (the outbox a
// publish writes), a queued run has no `finished_at`, an unknown trigger or status is refused, one
// site-wide run is queued at a time, and the three jobs have their cron. Each case runs in an owner
// transaction that is rolled back.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** One statement under a savepoint: null, or its SQLSTATE. */
const attempt = async (tx: Tx, query: string) => {
  await tx`SAVEPOINT c`;
  try {
    await tx.unsafe(query);
    await tx`RELEASE SAVEPOINT c`;
    return null;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT c`;
    return (error as { code?: string }).code ?? 'error';
  }
};

describe.skipIf(!ready)('migration 0250: the publish outbox (P-0853, TRX-627)', () => {
  afterAll(() => owner.end());

  test('a queued run takes a trigger and queued_at; a queued run cannot be finished; bad values are refused', async () => {
    const outcome = await rolledBack(async (tx) => {
      const [row] = await tx<{ status: string; trigger: string; queued: boolean }[]>`
        INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
        VALUES ('site_pages', 'p', 3, 'queued', 'unpublish')
        RETURNING status, trigger, queued_at IS NOT NULL AS queued`;
      const defaults = await tx<{ status: string; trigger: string }[]>`
        INSERT INTO cms_publish_runs (entity_type, entity_id, version)
        VALUES ('site_pages', 'q', 1) RETURNING status, trigger`;
      return {
        row,
        defaults: defaults[0],
        finishedQueued: await attempt(
          tx,
          `INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, finished_at)
           VALUES ('site', 'x', 1, 'queued', now())`,
        ),
        unfinishedDone: await attempt(
          tx,
          `INSERT INTO cms_publish_runs (entity_type, entity_id, version, status)
           VALUES ('site', 'y', 1, 'succeeded')`,
        ),
        badTrigger: await attempt(
          tx,
          `INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
           VALUES ('site', 'z', 1, 'queued', 'manual')`,
        ),
        badStatus: await attempt(
          tx,
          `INSERT INTO cms_publish_runs (entity_type, entity_id, version, status)
           VALUES ('site', 'w', 1, 'waiting')`,
        ),
      };
    });
    expect(outcome).toEqual({
      row: { status: 'queued', trigger: 'unpublish', queued: true },
      defaults: { status: 'running', trigger: 'publish' },
      finishedQueued: '23514',
      unfinishedDone: '23514',
      badTrigger: '23514',
      badStatus: '23514',
    });
  });

  test('one site-wide run is queued at a time; item runs are not limited', async () => {
    const outcome = await rolledBack(async (tx) => {
      await tx`DELETE FROM cms_publish_runs WHERE status = 'queued' AND entity_type = 'site'`;
      const site = `INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
                    VALUES ('site', 'site', 1, 'queued', 'rebuild')`;
      const item = `INSERT INTO cms_publish_runs (entity_type, entity_id, version, status)
                    VALUES ('site_pages', 'same', 1, 'queued')`;
      return [
        await attempt(tx, site),
        await attempt(tx, site),
        await attempt(tx, item),
        await attempt(tx, item),
      ];
    });
    expect(outcome).toEqual([null, '23505', null, null]);
  });

  test('content.schedule and site.publish run every minute, site.rebuild every five minutes', async () => {
    const rows = await owner<{ name: string; cron: string; schedule: string }[]>`
      SELECT name, cron, schedule FROM worker_jobs
       WHERE name IN ('content.schedule', 'site.publish', 'site.rebuild') ORDER BY name`;
    expect([...rows]).toEqual([
      { name: 'content.schedule', cron: '* * * * *', schedule: 'every minute' },
      {
        name: 'site.publish',
        cron: '* * * * *',
        schedule: 'on publish (queued runs picked up within a minute)',
      },
      { name: 'site.rebuild', cron: '*/5 * * * *', schedule: 'daily and at section windows' },
    ]);
  });
});
