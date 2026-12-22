import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0248_redirect_events_ingest.sql (P-0852, TRX-626, TRX-639) on a real database:
// record_redirect_counts() adds a batch's hits to web_redirects_daily per day and dimension, refuses
// a whole batch whose shape or bounds are wrong (never an IP: MOD-15 rule 21), and only the member
// API may execute it. Each test runs in a transaction that is rolled back.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

type Tx = postgres.TransactionSql;
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const row = (over: Record<string, unknown> = {}) => ({
  day: today(),
  event: 'store_redirect',
  store: 'app_store',
  src: 'test-0248',
  placement: 'hero',
  campaign: '',
  country: 'NG',
  hits: 3,
  ...over,
});

/** Runs `body` in a transaction that is always rolled back. */
const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let result: T | undefined;
  await owner
    .begin(async (tx) => {
      result = await body(tx);
      throw new Error('rollback');
    })
    .catch((error: Error) => {
      if (error.message !== 'rollback') throw error;
    });
  return result as T;
};
/** As the member API: the function under app_api; the error code, or the rows written. */
const call = async (tx: Tx, rows: unknown) => {
  await tx.unsafe('SAVEPOINT s');
  await tx.unsafe('SET LOCAL ROLE app_api');
  try {
    const [r] = await tx<{ n: number }[]>`
      SELECT record_redirect_counts(${JSON.stringify(rows)}::text::jsonb) AS n`;
    await tx.unsafe('RESET ROLE');
    return r!.n;
  } catch (error) {
    await tx.unsafe('ROLLBACK TO SAVEPOINT s');
    await tx.unsafe('RESET ROLE');
    return `${(error as { code?: string }).code} ${(error as Error).message}`;
  }
};
const hits = (tx: Tx, src: string) =>
  tx<{ day: string; store: string; hits: number }[]>`
    SELECT day::text AS day, store, hits FROM web_redirects_daily WHERE src = ${src}
     ORDER BY day, store`;

describe.skipIf(!ready)('0248 · record_redirect_counts (P-0852)', () => {
  test('MOD-15 rule 21: counts land with no IP; a second batch adds to the day; days from two days ago are taken', async () => {
    const seen = await rolledBack(async (tx) => {
      const first = await call(tx, [row(), row({ store: 'google_play', hits: 1 })]);
      const again = await call(tx, [row({ hits: 2 }), row({ day: daysAgo(2), hits: 4 })]);
      return { first, again, rows: await hits(tx, 'test-0248') };
    });
    expect(seen.first).toBe(2);
    expect(seen.again).toBe(2);
    expect([...seen.rows]).toEqual([
      { day: daysAgo(2), store: 'app_store', hits: 4 },
      { day: today(), store: 'app_store', hits: 5 },
      { day: today(), store: 'google_play', hits: 1 },
    ]);
  });

  test('MOD-15 rule 21: a whole batch is refused for an IP or any other extra key, a missing key, or a bound out of range; nothing lands', async () => {
    const refused = await rolledBack(async (tx) => {
      const out: Record<string, unknown> = {};
      const cases: [string, unknown][] = [
        ['ip', [row({ ip: '192.0.2.1' })]],
        ['ua', [row(), row({ ua: 'agent' })]],
        ['missing key', [{ ...row(), country: undefined }]],
        ['not an array', row()],
        ['empty', []],
        ['too many', Array.from({ length: 501 }, () => row())],
        ['old day', [row({ day: daysAgo(3) })]],
        ['future day', [row({ day: daysAgo(-1) })]],
        ['bad date', [row({ day: '2026-02-30' })]],
        ['event', [row({ event: 'click' })]],
        ['store', [row({ store: 'web' })]],
        ['src upper case', [row({ src: 'Hero' })]],
        ['src too long', [row({ src: 'a'.repeat(41) })]],
        ['campaign space', [row({ campaign: 'a b' })]],
        ['country', [row({ country: 'ng' })]],
        ['hits zero', [row({ hits: 0 })]],
        ['hits fraction', [row({ hits: 1.5 })]],
        ['hits too many', [row({ hits: 1_000_001 })]],
        ['hits as text', [row({ hits: '3' })]],
      ];
      for (const [name, rows] of cases) out[name] = await call(tx, rows);
      return { out, rows: await hits(tx, 'test-0248') };
    });
    for (const [name, result] of Object.entries(refused.out)) {
      expect({ name, result }).toEqual({ name, result: '22023 invalid' });
    }
    expect([...refused.rows]).toEqual([]);
  });

  test('only the member API may execute it', async () => {
    const [grants] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('app_api', 'record_redirect_counts(jsonb)', 'EXECUTE') AS api,
             has_function_privilege('app_worker', 'record_redirect_counts(jsonb)', 'EXECUTE') AS worker,
             has_function_privilege('app_admin_api', 'record_redirect_counts(jsonb)', 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname = 'record_redirect_counts' AND x.grantee = 0) AS public`;
    expect({ ...grants }).toEqual({ api: true, worker: false, admin: false, public: false });
  });
});
