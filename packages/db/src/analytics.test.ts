import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import {
  analyticsPartitionCoverage,
  ANALYTICS_PARTITION_MONTHS,
  coveredMonths,
  hasAnalyticsConsent,
  partitionName,
} from './analytics';
import { createDatabase, type Database } from './client';
import { analyticsEvents, consentRecords, currentConsents, users } from './schema';
import { databaseReady } from './test-env';
import { type Tx, withAdminTx } from './transactions';

// MOD-18-DB-01 [1MM-STD-01 §3.3 Models]: the month arithmetic of the partition check, then on
// PostgreSQL 16 the `analytics_events` model (insert, routing to its month or to the default
// partition), the analytics consent read and the partition check. The admin login is used with
// app.env = staging; every row is synthetic and written in a transaction that is rolled back.
// The months are fixed, inside or outside the partitions migration 0001 makes (November 2026 for
// 14 months), so the tests do not depend on the day they run; January 2025 is avoided because
// the worker's partitions.retain test makes that month for a while.

describe('the months the partition check covers (GAP-MOD18-14)', () => {
  test('this month and the next two, in UTC, across a year end', () => {
    expect(ANALYTICS_PARTITION_MONTHS).toBe(3);
    expect(coveredMonths(new Date('2026-12-10T12:00:00Z'))).toEqual([
      '2026-12-01',
      '2027-01-01',
      '2027-02-01',
    ]);
    // The month is taken in UTC: 23:30 UTC on 31 January is still January.
    expect(coveredMonths(new Date('2027-01-31T23:30:00Z'))).toEqual([
      '2027-01-01',
      '2027-02-01',
      '2027-03-01',
    ]);
    expect(coveredMonths(new Date('2027-03-01T00:00:00Z'), 1)).toEqual(['2027-03-01']);
  });

  test('the partition name is the one ensure_monthly_partitions gives', () => {
    expect(partitionName('2027-01-01')).toBe('analytics_events_p202701');
    expect(partitionName('2026-12-01', 'messages')).toBe('messages_p202612');
  });
});

const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('MOD-18 analytics on PostgreSQL', () => {
  let admin: Database;
  const run = crypto.randomUUID().slice(0, 8);

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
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

  test('every model column can be selected, from the table and the view', async () => {
    expect(await admin.db.select().from(analyticsEvents).limit(0)).toEqual([]);
    expect(await admin.db.select().from(currentConsents).limit(0)).toEqual([]);
  });

  test('an insert reads back with its defaults and lands in its month, or the default partition', async () => {
    const name = `test.db01_${run}`.replace(/-/g, '_');
    const seen = await rolledBack(async (tx) => {
      const [inMonth] = await tx
        .insert(analyticsEvents)
        .values({
          occurredAt: new Date('2027-01-15T10:00:00Z'),
          eventName: name,
          platform: 'ios',
          locale: 'pcm',
          country: 'NG',
          plan: 'gold',
          properties: { step: 2 },
        })
        .returning();
      // No partition for March 2024: the row goes to analytics_events_default.
      await tx
        .insert(analyticsEvents)
        .values({ occurredAt: new Date('2024-03-02T08:00:00Z'), eventName: name });
      const where = await tx.execute(sql`
        SELECT tableoid::regclass::text AS partition, occurred_at
          FROM analytics_events WHERE event_name = ${name} ORDER BY occurred_at`);
      return { inMonth, where: where as unknown as { partition: string }[] };
    });
    expect(seen.inMonth).toMatchObject({
      eventName: name,
      platform: 'ios',
      locale: 'pcm',
      country: 'NG',
      plan: 'gold',
      properties: { step: 2 },
      userId: null,
      anonId: null,
    });
    expect(seen.inMonth?.id).toBeGreaterThan(0);
    expect(seen.inMonth?.receivedAt).toBeInstanceOf(Date);
    expect(seen.where.map((row) => row.partition)).toEqual([
      'analytics_events_default',
      'analytics_events_p202701',
    ]);
  });

  test('rule 4: the database refuses an event name outside ^[a-z0-9_.]{2,80}$', async () => {
    const refused = await rolledBack(async (tx) =>
      tx
        .insert(analyticsEvents)
        .values({ occurredAt: new Date('2027-01-15T10:00:00Z'), eventName: 'Bad Name' })
        .then(
          () => null,
          (e: unknown) => (e as { cause?: { code?: string } }).cause?.code ?? String(e),
        ),
    );
    expect(refused).toBe('23514');
  });

  test('consent: only a current analytics grant counts; a later withdrawal ends it', async () => {
    const seen = await rolledBack(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({ email: `db01-${run}@example.com` })
        .returning({ id: users.id });
      const userId = user?.id ?? '';
      const record = (
        kind: 'analytics' | 'marketing',
        action: 'granted' | 'withdrawn',
        at: string,
      ) =>
        tx.insert(consentRecords).values({
          userId,
          kind,
          action,
          version: 'v1',
          screenCode: 'LG6',
          createdAt: new Date(at),
        });
      const states: boolean[] = [await hasAnalyticsConsent(tx, userId)];
      await record('marketing', 'granted', '2026-12-01T09:00:00Z');
      states.push(await hasAnalyticsConsent(tx, userId));
      await record('analytics', 'granted', '2026-12-01T10:00:00Z');
      states.push(await hasAnalyticsConsent(tx, userId));
      await record('analytics', 'withdrawn', '2026-12-02T10:00:00Z');
      states.push(await hasAnalyticsConsent(tx, userId));
      await record('analytics', 'granted', '2026-12-03T10:00:00Z');
      states.push(await hasAnalyticsConsent(tx, userId));
      // Another member's grant says nothing about this one.
      states.push(await hasAnalyticsConsent(tx, crypto.randomUUID()));
      return states;
    });
    expect(seen).toEqual([false, false, true, false, true, false]);
  });

  test('the partition check reports the months the migrations made, and the ones missing', async () => {
    expect(await analyticsPartitionCoverage(admin.db, new Date('2027-01-10T00:00:00Z'))).toEqual({
      months: [
        { month: '2027-01-01', partition: 'analytics_events_p202701', present: true },
        { month: '2027-02-01', partition: 'analytics_events_p202702', present: true },
        { month: '2027-03-01', partition: 'analytics_events_p202703', present: true },
      ],
      missing: [],
    });
    // October 2026 comes before the first partition; November and December exist.
    const october = await analyticsPartitionCoverage(admin.db, new Date('2026-10-15T00:00:00Z'));
    expect(october.missing).toEqual(['analytics_events_p202610']);
    expect(october.months.map((month) => month.present)).toEqual([false, true, true]);
    // Far ahead, none is made yet.
    expect(
      (await analyticsPartitionCoverage(admin.db, new Date('2031-06-01T00:00:00Z'))).missing,
    ).toEqual(['analytics_events_p203106', 'analytics_events_p203107', 'analytics_events_p203108']);
  });

  test('the check only reads: a table with the right name that is not a partition does not count', async () => {
    const seen = await rolledBack(async (tx) => {
      // A temporary table, so nothing shared is changed; it is dropped with the rollback.
      await tx.execute(sql.raw('CREATE TEMP TABLE analytics_events_p203106 (id int)'));
      return analyticsPartitionCoverage(tx, new Date('2031-06-01T00:00:00Z'));
    });
    expect(seen.months[0]).toEqual({
      month: '2031-06-01',
      partition: 'analytics_events_p203106',
      present: false,
    });
  });

  test('a temporary partitioned parent of the same name, with its own partition, does not count (#267 review)', async () => {
    const seen = await rolledBack(async (tx) => {
      // Both in this session's temporary schema, dropped with the rollback: only the parent in
      // `public` is the one `partitions.ensure` fills.
      await tx.execute(
        sql.raw(
          'CREATE TEMP TABLE analytics_events (occurred_at timestamptz NOT NULL) PARTITION BY RANGE (occurred_at)',
        ),
      );
      await tx.execute(
        sql.raw(
          "CREATE TEMP TABLE analytics_events_p203106 PARTITION OF pg_temp.analytics_events FOR VALUES FROM ('2031-06-01') TO ('2031-07-01')",
        ),
      );
      const [temp] = (await tx.execute(sql`
        SELECT count(*)::int AS partitions FROM pg_inherits i
          JOIN pg_class p ON p.oid = i.inhparent
         WHERE p.relname = 'analytics_events' AND p.relnamespace = pg_my_temp_schema()`)) as unknown as {
        partitions: number;
      }[];
      return {
        partitions: temp?.partitions,
        coverage: await analyticsPartitionCoverage(tx, new Date('2031-06-01T00:00:00Z')),
      };
    });
    expect(seen.partitions).toBe(1);
    expect(seen.coverage.months[0]).toEqual({
      month: '2031-06-01',
      partition: 'analytics_events_p203106',
      present: false,
    });
  });
});
