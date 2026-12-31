import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0358_worker_job_retries.sql (P-1334, TRX-1108, GAP-MOD00-32): each catalogued
// job has its own retries, defaulting to what the worker used for every queue (2 retries, a first
// delay of 1 s), within bounds the database enforces. Writes run as the owner in a transaction
// that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

const sqlStateOf = async (fn: (tx: postgres.TransactionSql) => Promise<unknown>) => {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
    return 'ok';
  } catch (error) {
    if (error instanceof Rollback) return 'ok';
    return (error as { code?: string }).code ?? String(error);
  }
};

describe.skipIf(!ready)('migration 0358: per-job retries in the catalogue', () => {
  test('two required columns with the old defaults; every existing job has them', async () => {
    const columns = (
      await owner<{ name: string; type: string; nullable: string; fallback: string | null }[]>`
        SELECT column_name AS name, data_type AS type, is_nullable AS nullable,
               column_default AS fallback
          FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'worker_jobs'
           AND column_name IN ('retry_limit', 'retry_delay_seconds')
         ORDER BY column_name`
    ).map((row) => ({ ...row }));
    expect(columns).toEqual([
      { name: 'retry_delay_seconds', type: 'integer', nullable: 'NO', fallback: '1' },
      { name: 'retry_limit', type: 'smallint', nullable: 'NO', fallback: '2' },
    ]);
    const [rows] = await owner<{ n: number; other: number }[]>`
      SELECT count(*)::int AS n,
             count(*) FILTER (WHERE retry_limit <> 2 OR retry_delay_seconds <> 1)::int AS other
        FROM worker_jobs`;
    expect(rows!.n).toBeGreaterThan(0);
    expect(rows!.other).toBe(0);
  });

  test('the bounds: 0 to 20 retries, a first delay of 0 to 86400 seconds', async () => {
    const [job] = await owner<
      { name: string }[]
    >`SELECT name FROM worker_jobs ORDER BY name LIMIT 1`;
    const set = (limit: number, delay: number) =>
      sqlStateOf(
        (tx) => tx`
          UPDATE worker_jobs SET retry_limit = ${limit}, retry_delay_seconds = ${delay}
           WHERE name = ${job!.name}`,
      );
    expect(await set(0, 0)).toBe('ok');
    expect(await set(20, 86_400)).toBe('ok');
    expect(await set(21, 1)).toBe('23514');
    expect(await set(-1, 1)).toBe('23514');
    expect(await set(2, 86_401)).toBe('23514');
    expect(await set(2, -1)).toBe('23514');
  });
});
