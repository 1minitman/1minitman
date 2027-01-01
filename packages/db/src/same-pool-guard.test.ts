import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql as q } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import {
  guardSamePool,
  outsideTransaction,
  samePoolGuardMode,
  SamePoolQueryError,
} from './same-pool-guard';
import { databaseReady } from './test-env';

// P-1412 (TRX-1187): the detector refuses a query on a pool made inside one of that pool's own
// transactions, in the same async context; everything else runs as before.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ admin: url });

const codeOf = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'ran';
  } catch (error) {
    // Drizzle wraps a driver error in its own, with the driver's as the cause.
    for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
      if (e instanceof SamePoolQueryError) return 'refused';
    }
    return String(error);
  }
};

test('the mode comes from DB_SAME_POOL_GUARD, off by default', () => {
  expect(samePoolGuardMode({})).toBeNull();
  expect(samePoolGuardMode({ DB_SAME_POOL_GUARD: 'throw' })).toBe('throw');
  expect(samePoolGuardMode({ DB_SAME_POOL_GUARD: 'log' })).toBe('log');
  expect(samePoolGuardMode({ DB_SAME_POOL_GUARD: 'yes' })).toBeNull();
});

describe.skipIf(!ready)('same-pool detector (P-1412)', () => {
  let raw: postgres.Sql;
  let other: postgres.Sql;
  let pool: postgres.Sql;

  beforeAll(() => {
    raw = postgres(url ?? '', { max: 3, onnotice: () => {} });
    other = postgres(url ?? '', { max: 1, onnotice: () => {} });
    pool = guardSamePool(raw, 'throw', 'test');
  });
  afterAll(async () => {
    await raw.end({ timeout: 5 });
    await other.end({ timeout: 5 });
  });

  test('inside a transaction, a query on the pool is refused; on the transaction it runs', async () => {
    const outcome = await pool.begin(async (tx) => {
      await tx`SELECT 1`;
      return {
        tagged: await codeOf(pool`SELECT 1`),
        unsafe: await codeOf(pool.unsafe('SELECT 1')),
        begin: await codeOf(pool.begin((inner) => inner`SELECT 1`)),
        onTx: await codeOf(tx`SELECT 1`),
        otherPool: await codeOf(other`SELECT 1`),
      };
    });
    expect(outcome).toEqual({
      tagged: 'refused',
      unsafe: 'refused',
      begin: 'refused',
      onTx: 'ran',
      otherPool: 'ran',
    });
  });

  test('a fragment built on the pool and run on the transaction is not counted', async () => {
    const rows = await pool.begin(async (tx) => {
      const where = pool`WHERE n = 1`;
      return tx<{ n: number }[]>`SELECT n FROM (VALUES (1), (2)) AS t(n) ${where}`;
    });
    expect(rows.map((row) => row.n)).toEqual([1]);
  });

  test('outside a transaction, and after one ends, the pool answers as before', async () => {
    expect(await codeOf(pool`SELECT 1`)).toBe('ran');
    await pool.begin((tx) => tx`SELECT 1`);
    expect(await codeOf(pool`SELECT 1`)).toBe('ran');
    // Two transactions side by side, each in its own context: neither is the other's.
    const both = await Promise.all([
      pool.begin((tx) => tx`SELECT 1 AS a`),
      pool.begin((tx) => tx`SELECT 2 AS b`),
    ]);
    expect(both.length).toBe(2);
  });

  test('outsideTransaction runs a deliberate second actor, and only what it wraps', async () => {
    await pool.begin(async () => {
      // Built and awaited inside the escape, later continuations included: it runs.
      const second = outsideTransaction(async () => {
        await Bun.sleep(1);
        return pool<{ v: number }[]>`SELECT 3 AS v`;
      });
      expect((await second)[0]?.v).toBe(3);
      expect(await codeOf(outsideTransaction(() => pool.begin((tx) => tx`SELECT 1`)))).toBe('ran');
      // Built inside and awaited back in the transaction (refund-sync's marker): still exempt.
      const built = outsideTransaction(() => pool<{ v: number }[]>`SELECT 4 AS v`);
      expect((await built)[0]?.v).toBe(4);
      // Back in the transaction's context, the pool is refused again.
      expect(await codeOf(pool`SELECT 1`)).toBe('refused');
    });
  });

  test('through Drizzle, as the transaction helpers use it', async () => {
    const db = drizzle(pool);
    const outcome = await db.transaction(async (tx) => ({
      onPool: await codeOf(db.execute(q`SELECT 1`)),
      onTx: await codeOf(tx.execute(q`SELECT 1`)),
    }));
    expect(outcome).toEqual({ onPool: 'refused', onTx: 'ran' });
  });

  test('a refused query is still a Promise, so a rejects assertion works on it', async () => {
    await pool.begin(async () => {
      const pending = pool`SELECT 1`;
      expect(pending).toBeInstanceOf(Promise);
      await expect(pending).rejects.toBeInstanceOf(SamePoolQueryError);
    });
    await expect(pool`SELECT 1/0`).rejects.toThrow('division by zero');
  });

  test('log mode runs the query and writes one line naming the pool', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'same-pool-')), 'log.jsonl');
    const logged = guardSamePool(raw, 'log', 'logged', path);
    const value = await logged.begin(
      async () => (await logged<{ v: number }[]>`SELECT 7 AS v`)[0]?.v,
    );
    expect(value).toBe(7);
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ label: 'logged', via: 'sql``' });
  });
});
