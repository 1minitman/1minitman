import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { and, sql, type SQL } from 'drizzle-orm';
import { bigint, integer, PgDialect, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from './client';
import {
  isKeysetId,
  isKeysetKey,
  isKeysetSortKey,
  KEYSET_TIMESTAMP_MAX,
  KEYSET_TIMESTAMP_MIN,
  keysetKey,
  keysetPage,
  keysetPlan,
  splitKeysetLeadKey,
  type KeysetPosition,
  type KeysetSort,
} from './keyset';
import { databaseReady } from './test-env';
import { type Tx, withAdminTx } from './transactions';

// MOD-00 plan rule 7: lists never use OFFSET. Unit tests for key checks and page assembly, then
// behaviour tests on PostgreSQL 16 that walk a whole list forwards and backwards and compare it
// with one ORDER BY over every row. The rows live in a temporary table that is rolled back.

describe('isKeysetKey', () => {
  test.each([
    ['timestamp', '1764151200123456', true],
    ['timestamp', '-1', true],
    ['timestamp', '-210866803200000000', true],
    ['timestamp', '-210866803200000001', false],
    ['timestamp', '576460752303423487', true],
    ['timestamp', '576460752303423488', false],
    ['timestamp', '9223372036854775807', false],
    ['integer', '9223372036854775807', true],
    ['integer', '9223372036854775808', false],
    ['timestamp', '12.5', false],
    ['timestamp', '1; DROP TABLE users', false],
    ['integer', '42', true],
    ['integer', '4x', false],
    ['numeric', '-12.50', true],
    ['numeric', '1e5', false],
    ['uuid', '0193b1f4-7c2a-7d3e-8f00-000000000001', true],
    ['uuid', 'not-a-uuid', false],
    ['text', 'Ada', true],
    ['text', 'x'.repeat(257), false],
    ['text', 'a\u0000b', false],
    ['citext', '', true],
  ] as const)('%s %p is %p', (kind, key, expected) => {
    expect(isKeysetKey(kind, key)).toBe(expected);
  });

  test('a non-string key or id is refused', () => {
    expect(isKeysetKey('integer', 42)).toBe(false);
    expect(isKeysetId(null)).toBe(false);
    expect(isKeysetId('0193b1f4-7c2a-7d3e-8f00-000000000001')).toBe(true);
  });

  test.each([
    ['1', true],
    ['0', true],
    ['9007199254740993', true],
    ['9223372036854775807', true],
    ['9223372036854775808', false],
    ['01', false],
    ['-1', false],
    ['1.0', false],
    ['1e3', false],
    ['', false],
    ['1; DROP TABLE users', false],
  ] as const)('a bigint id %s is accepted: %p', (id, ok) => {
    expect(isKeysetId(id, 'bigint')).toBe(ok);
    // A bigint id is never taken for a uuid one.
    expect(isKeysetId(id, 'uuid')).toBe(false);
    expect(isKeysetId(2 ** 53, 'bigint')).toBe(false);
    expect(isKeysetId('0193b1f4-7c2a-7d3e-8f00-000000000001', 'bigint')).toBe(false);
  });
});

describe('keysetPlan', () => {
  const t = pgTable('t', { id: uuid().primaryKey(), n: integer().notNull() });
  const sort: KeysetSort = { column: t.n, kind: 'integer', direction: 'asc' };

  test('the first page has no condition and fetches one row more than the page', () => {
    const plan = keysetPlan({ sort, id: t.id, limit: 25 });
    expect(plan.where).toBeUndefined();
    expect(plan.fetch).toBe(26);
    expect(plan.orderBy).toHaveLength(2);
  });

  test('a malformed position or limit never reaches SQL', () => {
    const bad: KeysetPosition = { key: '1 OR 1=1', id: crypto.randomUUID(), toward: 'next' };
    expect(() => keysetPlan({ sort, id: t.id, limit: 25, position: bad })).toThrow(RangeError);
    const badId: KeysetPosition = { key: '1', id: 'x', toward: 'next' };
    expect(() => keysetPlan({ sort, id: t.id, limit: 25, position: badId })).toThrow(RangeError);
    expect(() => keysetPlan({ sort, id: t.id, limit: 0 })).toThrow(RangeError);
    // The id is checked against the list's own id type: a number where a uuid is due, and back.
    const numberId: KeysetPosition = { key: '1', id: '42', toward: 'next' };
    expect(() => keysetPlan({ sort, id: t.id, limit: 25, position: numberId })).toThrow(RangeError);
    const uuidId: KeysetPosition = { key: '1', id: crypto.randomUUID(), toward: 'next' };
    expect(() =>
      keysetPlan({ sort, id: t.id, idKind: 'bigint', limit: 25, position: uuidId }),
    ).toThrow(RangeError);
  });

  test('P-1207: a null key starts a page of a nulls-last sort only', () => {
    const nullable: KeysetSort = { ...sort, nulls: 'last' };
    const position = { key: null, id: crypto.randomUUID(), toward: 'next' as const };
    expect(isKeysetSortKey(nullable, null)).toBe(true);
    expect(isKeysetSortKey(sort, null)).toBe(false);
    expect(isKeysetSortKey(nullable, '7')).toBe(true);
    expect(isKeysetSortKey(nullable, '1 OR 1=1')).toBe(false);
    expect(() => keysetPlan({ sort, id: t.id, limit: 25, position })).toThrow(RangeError);
    expect(keysetPlan({ sort: nullable, id: t.id, limit: 25, position }).where).toBeDefined();
    const bad = { key: '1 OR 1=1', id: crypto.randomUUID(), toward: 'prev' as const };
    expect(() => keysetPlan({ sort: nullable, id: t.id, limit: 25, position: bad })).toThrow(
      RangeError,
    );
  });
});

describe('P-1211: a sort with a lead key (GAP-MOD04-26)', () => {
  const t = pgTable('t', {
    id: uuid().primaryKey(),
    n: integer().notNull(),
    at: timestamp('at', { withTimezone: true }),
  });
  const dialect = new PgDialect();
  const ID = '0193b1f4-7c2a-7d3e-8f00-000000000001';
  const render = (plan: ReturnType<typeof keysetPlan>) => ({
    where: plan.where ? dialect.sqlToQuery(plan.where) : null,
    orderBy: plan.orderBy.map((part) => dialect.sqlToQuery(part).sql),
    key: dialect.sqlToQuery(plan.key).sql,
  });
  const queue: KeysetSort = {
    lead: { column: t.n, kind: 'integer', direction: 'desc' },
    column: t.at,
    kind: 'timestamp',
    direction: 'asc',
  };
  const epoch = (p: number) =>
    `(timestamptz 'epoch' + ($${p}::bigint / 1000000) * interval '1 second' + ($${p + 1}::bigint % 1000000) * interval '1 microsecond')`;

  // Captured from the helper before P-1211: sorts without a lead build the same SQL, byte for byte.
  test.each([
    [
      'integer asc, next',
      { column: t.n, kind: 'integer', direction: 'asc' },
      '3',
      'next',
      '("t"."n", "t"."id") > ($1::bigint, $2::uuid)',
      ['"t"."n" asc', '"t"."id" asc'],
      '("t"."n")::text',
    ],
    [
      'integer asc, prev',
      { column: t.n, kind: 'integer', direction: 'asc' },
      '3',
      'prev',
      '("t"."n", "t"."id") < ($1::bigint, $2::uuid)',
      ['"t"."n" desc', '"t"."id" desc'],
      '("t"."n")::text',
    ],
    [
      'timestamp desc, next',
      { column: t.at, kind: 'timestamp', direction: 'desc' },
      '1764151200123456',
      'next',
      `("t"."at", "t"."id") < (${epoch(1)}, $3::uuid)`,
      ['"t"."at" desc', '"t"."id" desc'],
      '((extract(epoch from "t"."at") * 1000000)::bigint)::text',
    ],
    [
      'nulls last, keyed row, next',
      { column: t.at, kind: 'timestamp', direction: 'desc', nulls: 'last' },
      '1764151200123456',
      'next',
      `("t"."at" IS NULL OR ("t"."at", "t"."id") < (${epoch(1)}, $3::uuid))`,
      ['"t"."at" desc nulls last', '"t"."id" desc'],
      '((extract(epoch from "t"."at") * 1000000)::bigint)::text',
    ],
    [
      'nulls last, NULL row, prev',
      { column: t.at, kind: 'timestamp', direction: 'desc', nulls: 'last' },
      null,
      'prev',
      '("t"."at" IS NOT NULL OR "t"."id" > $1::uuid)',
      ['"t"."at" asc nulls first', '"t"."id" asc'],
      '((extract(epoch from "t"."at") * 1000000)::bigint)::text',
    ],
  ] as const)('%s: unchanged', (_, sort, key, toward, where, orderBy, keySql) => {
    const plan = render(
      keysetPlan({
        sort: sort as KeysetSort,
        id: t.id,
        limit: 5,
        position: { key, id: ID, toward },
      }),
    );
    expect(plan.where?.sql).toBe(where);
    expect(plan.orderBy).toEqual([...orderBy]);
    expect(plan.key).toBe(keySql);
  });

  test('the order is lead, column, id; the condition spells the mixed directions out', () => {
    const first = render(keysetPlan({ sort: queue, id: t.id, limit: 5 }));
    expect(first.where).toBeNull();
    expect(first.orderBy).toEqual(['"t"."n" desc', '"t"."at" asc', '"t"."id" asc']);
    expect(first.key).toBe(
      `("t"."n")::text || ',' || ((extract(epoch from "t"."at") * 1000000)::bigint)::text`,
    );
    const next = render(
      keysetPlan({
        sort: queue,
        id: t.id,
        limit: 5,
        position: { key: '5,1764151200123456', id: ID, toward: 'next' },
      }),
    );
    expect(next.where?.sql).toBe(
      `("t"."n" < $1::bigint OR ("t"."n" = $2::bigint AND ("t"."at", "t"."id") > (${epoch(3)}, $5::uuid)))`,
    );
    expect(next.where?.params).toEqual(['5', '5', '1764151200123456', '1764151200123456', ID]);
    const prev = render(
      keysetPlan({
        sort: queue,
        id: t.id,
        limit: 5,
        position: { key: '5,1764151200123456', id: ID, toward: 'prev' },
      }),
    );
    expect(prev.where?.sql).toBe(
      `("t"."n" > $1::bigint OR ("t"."n" = $2::bigint AND ("t"."at", "t"."id") < (${epoch(3)}, $5::uuid)))`,
    );
    expect(prev.orderBy).toEqual(['"t"."n" asc', '"t"."at" desc', '"t"."id" desc']);
  });

  test.each([
    ['5,1764151200123456', true],
    ['-3,0', true],
    ['5', false],
    ['1764151200123456', false],
    ['5,', false],
    [',1', false],
    ['5,1,2', false],
    ['x,1', false],
    ['5,1 OR 1=1', false],
    ['1 OR 1=1,5', false],
  ] as const)('a lead key %p is well formed: %p', (key, ok) => {
    expect(splitKeysetLeadKey('integer', 'timestamp', key) !== undefined).toBe(ok);
    expect(isKeysetSortKey(queue, key)).toBe(ok);
    const position = { key, id: ID, toward: 'next' as const };
    if (ok) expect(keysetPlan({ sort: queue, id: t.id, limit: 2, position }).where).toBeDefined();
    else
      expect(() => keysetPlan({ sort: queue, id: t.id, limit: 2, position })).toThrow(RangeError);
  });

  test('a lead sort takes no null key and is never nullable', () => {
    expect(isKeysetSortKey(queue, null)).toBe(false);
    expect(splitKeysetLeadKey('integer', 'timestamp', 5)).toBeUndefined();
    expect(() => keysetPlan({ sort: { ...queue, nulls: 'last' }, id: t.id, limit: 2 })).toThrow(
      RangeError,
    );
    // A single key of the column alone is still one for a sort without a lead.
    expect(isKeysetSortKey({ ...queue, lead: undefined }, '1764151200123456')).toBe(true);
  });
});

describe('keysetPage', () => {
  const row = (n: number) => ({ id: `id-${n}`, cursor_key: String(n) });
  const idOf = (r: { id: string }) => r.id;

  test('first page: next only when a row follows', () => {
    const more = keysetPage([row(1), row(2), row(3)], { limit: 2, idOf });
    expect(more.rows.map(idOf)).toEqual(['id-1', 'id-2']);
    expect(more.next).toEqual({ key: '2', id: 'id-2', toward: 'next' });
    expect(more.prev).toBeNull();
    expect(more.hasMore).toBe(true);

    const last = keysetPage([row(1)], { limit: 2, idOf });
    expect(last.next).toBeNull();
    expect(last.hasMore).toBe(false);
  });

  test('P-1207: a row with a NULL key gives a position with a null key', () => {
    const rows = [row(1), { id: 'id-n', cursor_key: null }, { id: 'id-m', cursor_key: null }];
    const page = keysetPage(rows, { limit: 2, idOf });
    expect(page.next).toEqual({ key: null, id: 'id-n', toward: 'next' });
  });

  test('a page read backwards is returned in list order with both cursors', () => {
    const position: KeysetPosition = { key: '5', id: 'id-5', toward: 'prev' };
    const page = keysetPage([row(4), row(3), row(2)], { limit: 2, position, idOf });
    expect(page.rows.map(idOf)).toEqual(['id-3', 'id-4']);
    expect(page.prev).toEqual({ key: '3', id: 'id-3', toward: 'prev' });
    expect(page.next).toEqual({ key: '4', id: 'id-4', toward: 'next' });
  });

  test('an empty page after a cursor has no cursors', () => {
    const position: KeysetPosition = { key: '5', id: 'id-5', toward: 'next' };
    expect(keysetPage([], { limit: 2, position, idOf })).toEqual({
      rows: [],
      next: null,
      prev: null,
      hasMore: false,
    });
  });
});

const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

const items = pgTable('keyset_items', {
  id: uuid().primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  name: text().notNull(),
  n: integer().notNull(),
});

describe.skipIf(!ready)('keyset pages on PostgreSQL', () => {
  let admin: Database;

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back');
    }
  }
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'db-tests',
    });
  });
  afterAll(() => admin.close());

  /**
   * 23 rows. Timestamps repeat (ties broken by id) and several differ only in the microsecond, so
   * a cursor rounded to the millisecond would lose rows. Names repeat with different case.
   */
  const seed = async (tx: Tx) => {
    await tx.execute(sql`CREATE TEMP TABLE keyset_items (
      id uuid PRIMARY KEY, created_at timestamptz NOT NULL, name text NOT NULL, n integer NOT NULL
    ) ON COMMIT DROP`);
    await tx.execute(sql`INSERT INTO keyset_items
      SELECT gen_random_uuid(),
             timestamptz '2026-11-26 10:00:00' + (i % 7) * interval '1 microsecond',
             (ARRAY['ada','Ada','bola','Chi'])[1 + i % 4],
             i % 5
      FROM generate_series(1, 23) AS i`);
  };

  const walk = async (tx: Tx, sort: KeysetSort, limit: number, filter?: SQL) => {
    const read = async (position?: KeysetPosition) => {
      const plan = keysetPlan({ sort, id: items.id, limit, position });
      const fetched = await tx
        .select({ id: items.id, cursor_key: plan.key })
        .from(items)
        .where(and(filter, plan.where))
        .orderBy(...plan.orderBy)
        .limit(plan.fetch);
      return keysetPage(fetched, { limit, position, idOf: (r) => r.id });
    };
    const forward: string[][] = [];
    let page = await read();
    forward.push(page.rows.map((r) => r.id));
    let lastPage = page;
    while (page.next) {
      page = await read(page.next);
      forward.push(page.rows.map((r) => r.id));
      lastPage = page;
    }
    const backward: string[][] = [];
    let back = lastPage;
    while (back.prev) {
      back = await read(back.prev);
      backward.unshift(back.rows.map((r) => r.id));
    }
    return { forward, backward, lastPage };
  };

  const expected = async (tx: Tx, order: SQL, filter?: SQL) =>
    (
      await tx
        .select({ id: items.id })
        .from(items)
        .where(filter)
        .orderBy(sql`${order}`)
    ).map((r) => r.id);

  test.each([
    ['timestamp asc', { kind: 'timestamp', direction: 'asc' }, sql`created_at asc, id asc`],
    ['timestamp desc', { kind: 'timestamp', direction: 'desc' }, sql`created_at desc, id desc`],
    ['integer asc', { kind: 'integer', direction: 'asc' }, sql`n asc, id asc`],
    ['text desc', { kind: 'text', direction: 'desc' }, sql`name desc, id desc`],
  ] as const)('%s: every row exactly once, forwards and backwards', async (_, s, order) => {
    const column =
      s.kind === 'timestamp' ? items.createdAt : s.kind === 'integer' ? items.n : items.name;
    const sort: KeysetSort = { column, kind: s.kind, direction: s.direction };
    const seen = await rolledBack(async (tx) => {
      await seed(tx);
      return { walked: await walk(tx, sort, 5), all: await expected(tx, order) };
    });
    expect(seen.all).toHaveLength(23);
    expect(seen.walked.forward.flat()).toEqual(seen.all);
    expect(seen.walked.forward.map((p) => p.length)).toEqual([5, 5, 5, 5, 3]);
    expect(seen.walked.lastPage.hasMore).toBe(false);
    // Backwards from the last page: the four earlier pages, identical to the forward ones.
    expect(seen.walked.backward).toEqual(seen.walked.forward.slice(0, -1));
  });

  test('a bigint id past 2^53 breaks ties exactly, forwards and backwards', async () => {
    // Nine rows share one timestamp; their ids are consecutive from 2^53, where neighbouring
    // values are the same JavaScript number. Only an id carried as text keeps them apart.
    const logs = pgTable('keyset_logs', {
      id: bigint({ mode: 'bigint' }).primaryKey(),
      createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    });
    const sort: KeysetSort = { column: logs.createdAt, kind: 'timestamp', direction: 'desc' };
    const seen = await rolledBack(async (tx) => {
      await tx.execute(sql`CREATE TEMP TABLE keyset_logs (
        id bigint PRIMARY KEY, created_at timestamptz NOT NULL
      ) ON COMMIT DROP`);
      await tx.execute(sql`INSERT INTO keyset_logs
        SELECT 9007199254740992 + i, timestamptz '2026-12-08 10:00:00'
        FROM generate_series(0, 8) AS i`);
      const read = async (position?: KeysetPosition) => {
        const plan = keysetPlan({ sort, id: logs.id, idKind: 'bigint', limit: 2, position });
        const fetched = await tx
          .select({ id: sql<string>`(${logs.id})::text`, cursor_key: plan.key })
          .from(logs)
          .where(plan.where)
          .orderBy(...plan.orderBy)
          .limit(plan.fetch);
        return keysetPage(fetched, { limit: 2, position, idOf: (r) => r.id });
      };
      const forward: string[] = [];
      let page = await read();
      forward.push(...page.rows.map((r) => r.id));
      while (page.next) {
        page = await read(page.next);
        forward.push(...page.rows.map((r) => r.id));
      }
      const backward: string[] = page.rows.map((r) => r.id);
      while (page.prev) {
        page = await read(page.prev);
        backward.unshift(...page.rows.map((r) => r.id));
      }
      return { forward, backward };
    });
    const ids = Array.from({ length: 9 }, (_, i) => String(9007199254741000n - BigInt(i)));
    expect(seen.forward).toEqual(ids);
    expect(seen.backward).toEqual(ids);
    // The same ids as numbers collapse: the test would pass by accident with fewer distinct ids.
    expect(new Set(ids.map(Number)).size).toBeLessThan(ids.length);
  });

  test('a timestamp key at either end of its range pages exactly, without a cast error', async () => {
    const sort: KeysetSort = { column: items.createdAt, kind: 'timestamp', direction: 'asc' };
    const seen = await rolledBack(async (tx) => {
      await tx.execute(sql`CREATE TEMP TABLE keyset_items (
        id uuid PRIMARY KEY, created_at timestamptz NOT NULL, name text NOT NULL, n integer NOT NULL
      ) ON COMMIT DROP`);
      // The first and last instants a cursor carries, and their neighbours one microsecond inside.
      await tx.execute(sql`INSERT INTO keyset_items VALUES
        (gen_random_uuid(), '4714-11-24 00:00:00+00 BC', 'a', 1),
        (gen_random_uuid(), '4714-11-24 00:00:00.000001+00 BC', 'b', 2),
        (gen_random_uuid(), '20237-04-25 10:45:03.423486+00', 'c', 3),
        (gen_random_uuid(), '20237-04-25 10:45:03.423487+00', 'd', 4)`);
      const read = async (position?: KeysetPosition) => {
        const plan = keysetPlan({ sort, id: items.id, limit: 10, position });
        const rows = await tx
          .select({ id: items.id, name: items.name, cursor_key: plan.key })
          .from(items)
          .where(plan.where)
          .orderBy(...plan.orderBy)
          .limit(plan.fetch);
        return keysetPage(rows, { limit: 10, position, idOf: (r) => r.id }).rows;
      };
      const all = await read();
      const after = await read({ key: all[0]!.cursor_key, id: all[0]!.id, toward: 'next' });
      const before = await read({ key: all[3]!.cursor_key, id: all[3]!.id, toward: 'prev' });
      return { all, after, before };
    });
    expect(seen.all.map((r) => r.cursor_key)).toEqual([
      String(KEYSET_TIMESTAMP_MIN),
      String(KEYSET_TIMESTAMP_MIN + 1n),
      String(KEYSET_TIMESTAMP_MAX - 1n),
      String(KEYSET_TIMESTAMP_MAX),
    ]);
    expect(seen.after.map((r) => r.name)).toEqual(['b', 'c', 'd']);
    expect(seen.before.map((r) => r.name)).toEqual(['a', 'b', 'c']);
  });

  test('the page condition combines with the list filter', async () => {
    const sort: KeysetSort = { column: items.createdAt, kind: 'timestamp', direction: 'asc' };
    const filter = sql`${items.n} <> 0`;
    const seen = await rolledBack(async (tx) => {
      await seed(tx);
      return {
        walked: await walk(tx, sort, 25, filter),
        all: await expected(tx, sql`created_at asc, id asc`, filter),
      };
    });
    expect(seen.walked.forward.flat()).toEqual(seen.all);
    expect(seen.walked.forward).toHaveLength(1);
  });

  describe('P-1207: a nulls-last sort (GAP-MOD05-16)', () => {
    const sparse = pgTable('keyset_sparse', {
      id: uuid().primaryKey(),
      seenAt: timestamp('seen_at', { withTimezone: true, mode: 'date' }),
      name: text(),
    });
    /**
     * 29 rows: 11 never seen and 10 with no name, so the NULL block spans pages of 4 in either
     * direction; seen_at and lower(name) repeat, so ties are broken by the id inside and outside
     * the NULL block.
     */
    const seedSparse = async (tx: Tx) => {
      await tx.execute(sql`CREATE TEMP TABLE keyset_sparse (
        id uuid PRIMARY KEY, seen_at timestamptz, name text
      ) ON COMMIT DROP`);
      await tx.execute(sql`INSERT INTO keyset_sparse
        SELECT gen_random_uuid(),
               CASE WHEN i % 8 IN (1, 4, 6) THEN NULL
                    ELSE timestamptz '2026-12-28 10:00:00' + (i % 5) * interval '1 microsecond' END,
               CASE WHEN i % 3 = 0 OR i = 29 THEN NULL ELSE (ARRAY['ada','Ada','bola','Chi'])[1 + i % 4] END
        FROM generate_series(1, 29) AS i`);
    };
    const walkSparse = async (tx: Tx, sort: KeysetSort, limit: number) => {
      const read = async (position?: KeysetPosition<string | null>) => {
        const plan = keysetPlan({ sort, id: sparse.id, limit, position });
        const fetched = await tx
          .select({ id: sparse.id, cursor_key: sql<string | null>`${plan.key}` })
          .from(sparse)
          .where(plan.where)
          .orderBy(...plan.orderBy)
          .limit(plan.fetch);
        return keysetPage(fetched, { limit, position, idOf: (r) => r.id });
      };
      const forward: string[][] = [];
      let page = await read();
      forward.push(page.rows.map((r) => r.id));
      while (page.next) {
        page = await read(page.next);
        forward.push(page.rows.map((r) => r.id));
      }
      const backward: string[][] = [];
      while (page.prev) {
        page = await read(page.prev);
        backward.unshift(page.rows.map((r) => r.id));
      }
      return { forward, backward };
    };
    const lowerName = sql`lower(${sparse.name})`;

    test.each([
      [
        'timestamp desc',
        { column: sparse.seenAt, kind: 'timestamp', direction: 'desc' },
        sql`seen_at desc nulls last, id desc`,
      ],
      [
        'timestamp asc',
        { column: sparse.seenAt, kind: 'timestamp', direction: 'asc' },
        sql`seen_at asc nulls last, id asc`,
      ],
      [
        'lower(text) asc',
        { column: lowerName, kind: 'text', direction: 'asc' },
        sql`lower(name) asc nulls last, id asc`,
      ],
      [
        'lower(text) desc',
        { column: lowerName, kind: 'text', direction: 'desc' },
        sql`lower(name) desc nulls last, id desc`,
      ],
    ] as const)(
      '%s: every row once, NULL rows last, forwards and backwards',
      async (_, s, order) => {
        const sort: KeysetSort = { ...s, nulls: 'last' };
        const seen = await rolledBack(async (tx) => {
          await seedSparse(tx);
          const all = await tx
            .select({ id: sparse.id, key: sql<string | null>`${keysetKey(sort)}` })
            .from(sparse)
            .orderBy(sql`${order}`);
          return { walked: await walkSparse(tx, sort, 4), all };
        });
        const ids = seen.all.map((r) => r.id);
        expect(ids).toHaveLength(29);
        // The NULL block is last, and not on one page alone.
        const firstNull = seen.all.findIndex((r) => r.key === null);
        expect(firstNull).toBeGreaterThan(0);
        expect(seen.all.slice(firstNull).every((r) => r.key === null)).toBe(true);
        expect(firstNull % 4).not.toBe(0);
        expect(seen.walked.forward.flat()).toEqual(ids);
        expect(new Set(seen.walked.forward.flat()).size).toBe(29);
        expect(seen.walked.forward.map((p) => p.length)).toEqual([4, 4, 4, 4, 4, 4, 4, 1]);
        expect(seen.walked.backward).toEqual(seen.walked.forward.slice(0, -1));
      },
    );

    test('a sort without nulls keeps its condition and order: no NULL clause', () => {
      const plain = keysetPlan({
        sort: { column: items.n, kind: 'integer', direction: 'asc' },
        id: items.id,
        limit: 5,
        position: { key: '3', id: crypto.randomUUID(), toward: 'next' },
      });
      const query = admin.db
        .select()
        .from(items)
        .where(plain.where)
        .orderBy(...plain.orderBy)
        .toSQL().sql;
      expect(query).toContain('order by');
      expect(query).not.toMatch(/null/i);
    });
  });

  describe('P-1211: a lead key in its own direction (GAP-MOD04-26)', () => {
    // 23 rows: n repeats (0–4) and created_at repeats within each n, so pages cross the lead's
    // boundaries and ties in both keys are broken by the id.
    test.each([
      [
        'lead desc, timestamp asc (the case queue order)',
        { direction: 'desc', column: 'timestamp', columnDirection: 'asc' },
        sql`n desc, created_at asc, id asc`,
      ],
      [
        'lead asc, timestamp desc',
        { direction: 'asc', column: 'timestamp', columnDirection: 'desc' },
        sql`n asc, created_at desc, id desc`,
      ],
      [
        'lead desc, text desc',
        { direction: 'desc', column: 'text', columnDirection: 'desc' },
        sql`n desc, name desc, id desc`,
      ],
    ] as const)('%s: every row once, forwards and backwards', async (_, s, order) => {
      const sort: KeysetSort = {
        lead: { column: items.n, kind: 'integer', direction: s.direction },
        column: s.column === 'timestamp' ? items.createdAt : items.name,
        kind: s.column,
        direction: s.columnDirection,
      };
      for (const limit of [1, 2, 3, 5]) {
        const seen = await rolledBack(async (tx) => {
          await seed(tx);
          return { walked: await walk(tx, sort, limit), all: await expected(tx, order) };
        });
        expect(seen.all).toHaveLength(23);
        expect(seen.walked.forward.flat()).toEqual(seen.all);
        expect(seen.walked.forward.length).toBe(Math.ceil(23 / limit));
        expect(seen.walked.backward).toEqual(seen.walked.forward.slice(0, -1));
      }
    });

    test('the key carries both values, and the filter still combines', async () => {
      const sort: KeysetSort = {
        lead: { column: items.n, kind: 'integer', direction: 'desc' },
        column: items.createdAt,
        kind: 'timestamp',
        direction: 'asc',
      };
      const seen = await rolledBack(async (tx) => {
        await seed(tx);
        const keys = await tx
          .select({ n: items.n, key: keysetKey(sort) })
          .from(items)
          .orderBy(sql`n desc, created_at asc, id asc`)
          .limit(1);
        const filter = sql`${items.name} = 'Ada'`;
        return {
          keys,
          walked: await walk(tx, sort, 2, filter),
          all: await expected(tx, sql`n desc, created_at asc, id asc`, filter),
        };
      });
      expect(seen.keys[0]!.key).toMatch(new RegExp(`^${seen.keys[0]!.n},\\d+$`));
      expect(seen.walked.forward.flat()).toEqual(seen.all);
      expect(seen.walked.backward).toEqual(seen.walked.forward.slice(0, -1));
    });
  });

  test('rows inserted ahead of the cursor do not shift the next page', async () => {
    const sort: KeysetSort = { column: items.n, kind: 'integer', direction: 'asc' };
    const seen = await rolledBack(async (tx) => {
      await seed(tx);
      const plan = keysetPlan({ sort, id: items.id, limit: 5 });
      const first = keysetPage(
        await tx
          .select({ id: items.id, cursor_key: plan.key })
          .from(items)
          .orderBy(...plan.orderBy)
          .limit(plan.fetch),
        { limit: 5, idOf: (r) => r.id },
      );
      // New rows sort before the cursor; OFFSET 5 would now repeat rows of the first page.
      await tx.execute(sql`INSERT INTO keyset_items
        SELECT gen_random_uuid(), now(), 'new', -1 FROM generate_series(1, 3)`);
      const nextPlan = keysetPlan({ sort, id: items.id, limit: 5, position: first.next! });
      const second = await tx
        .select({ id: items.id, cursor_key: nextPlan.key })
        .from(items)
        .where(nextPlan.where)
        .orderBy(...nextPlan.orderBy)
        .limit(nextPlan.fetch);
      return { first: first.rows.map((r) => r.id), second: second.map((r) => r.id) };
    });
    expect(seen.second.some((id) => seen.first.includes(id))).toBe(false);
  });
});
