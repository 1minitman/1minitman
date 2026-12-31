import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { recordingLogger } from '../platform/test-support';
import {
  SECURITY_INCIDENT_YEARS,
  securityIncidentsRetentionPart,
  HELP_VOTE_MONTHS,
  supportRetentionPart,
  TIME_PURGE_BATCH,
  VENDOR_HEALTH_CHECK_DAYS,
  vendorHealthChecksRetentionPart,
} from './time-purges';

// The vendor probe results part of retention.purge (P-1289, TRX-1063; GAP-MOD02-38) and the batch
// bound every time-based part shares, against a stand-in worker pool that answers each delete with
// a set number of rows. The deletes themselves are proven on PostgreSQL in
// time-purges.integration.test.ts.

const dialect = new PgDialect();

/** A worker pool whose deletes answer `batches` rows in turn (then none); records each delete. */
const workerAnswering = (batches: number[], onDelete?: () => void) => {
  const deletes: { sql: string; params: unknown[] }[] = [];
  let transactions = 0;
  const execute = (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    if (!/^\s*DELETE FROM/.test(compiled.sql)) return Promise.resolve([]);
    deletes.push({ sql: compiled.sql.replace(/\s+/g, ' ').trim(), params: compiled.params });
    onDelete?.();
    return Promise.resolve(Array.from({ length: batches.shift() ?? 0 }, () => ({})));
  };
  const database = {
    surface: 'worker',
    appEnv: 'local',
    statementTimeoutMs: 30_000,
    db: {
      transaction: (fn: (tx: { execute: typeof execute }) => Promise<unknown>) => {
        transactions += 1;
        return fn({ execute });
      },
    },
  } as unknown as Database;
  return { database, deletes, transactions: () => transactions };
};

describe('retention.purge: vendor probe results (GAP-MOD02-38)', () => {
  test('the part is MOD-02\'s "vendor_health.checks", enforcing the vendor_health_checks rule at 30 days', () => {
    const part = vendorHealthChecksRetentionPart();
    expect([part.name, part.owner, part.rules]).toEqual([
      'vendor_health.checks',
      'MOD-02',
      ['vendor_health_checks'],
    ]);
    expect(VENDOR_HEALTH_CHECK_DAYS).toBe(30);
  });

  test('one delete of at most 2,000 rows per transaction, probed over 30 days ago, no hold check; it stops at a short batch', async () => {
    const pool = workerAnswering([TIME_PURGE_BATCH, TIME_PURGE_BATCH, 7]);
    const counts = await vendorHealthChecksRetentionPart().run({
      database: pool.database,
      logger: recordingLogger(),
    });
    expect(counts).toEqual({ checks: 2 * TIME_PURGE_BATCH + 7 });
    expect(pool.deletes).toHaveLength(3);
    expect(pool.transactions()).toBe(3);
    for (const { sql, params } of pool.deletes) {
      expect(sql).toBe(
        'DELETE FROM "vendor_health_checks" WHERE "id" IN ( SELECT "id" FROM "vendor_health_checks" t ' +
          'WHERE t.checked_at < now() - make_interval(days => $1::int) LIMIT $2) RETURNING 1',
      );
      expect(params).toEqual([VENDOR_HEALTH_CHECK_DAYS, TIME_PURGE_BATCH]);
    }
  });

  test('a smaller batch bounds every statement, and the loop runs until a batch comes back short', async () => {
    const pool = workerAnswering([2, 2, 1]);
    const counts = await vendorHealthChecksRetentionPart({ batchSize: 2 }).run({
      database: pool.database,
      logger: recordingLogger(),
    });
    expect(counts).toEqual({ checks: 5 });
    expect(pool.deletes.map((d) => d.params)).toEqual([
      [30, 2],
      [30, 2],
      [30, 2],
    ]);
  });

  test('nothing due: one empty statement and a zero count', async () => {
    const pool = workerAnswering([]);
    expect(
      await vendorHealthChecksRetentionPart().run({
        database: pool.database,
        logger: recordingLogger(),
      }),
    ).toEqual({ checks: 0 });
    expect(pool.deletes).toHaveLength(1);
  });

  test('an aborted run stops before the next statement', async () => {
    const before = workerAnswering([TIME_PURGE_BATCH]);
    const stopped = new AbortController();
    stopped.abort();
    expect(
      await vendorHealthChecksRetentionPart().run({
        database: before.database,
        logger: recordingLogger(),
        signal: stopped.signal,
      }),
    ).toEqual({ checks: 0 });
    expect(before.deletes).toHaveLength(0);

    const controller = new AbortController();
    const during = workerAnswering([TIME_PURGE_BATCH, TIME_PURGE_BATCH], () => controller.abort());
    expect(
      await vendorHealthChecksRetentionPart().run({
        database: during.database,
        logger: recordingLogger(),
        signal: controller.signal,
      }),
    ).toEqual({ checks: TIME_PURGE_BATCH });
    expect(during.deletes).toHaveLength(1);
  });
});

describe('retention.purge: security incidents (GAP-MOD17-14, P-1324)', () => {
  test('the part is MOD-17\'s "security.incidents", enforcing the security_incidents rule at 7 years', () => {
    const part = securityIncidentsRetentionPart();
    expect([part.name, part.owner, part.rules]).toEqual([
      'security.incidents',
      'MOD-17',
      ['security_incidents'],
    ]);
    expect(SECURITY_INCIDENT_YEARS).toBe(7);
  });

  test('deletes only resolved or post-mortem incidents resolved over 7 years ago that no legal hold names, in bounded batches', async () => {
    const pool = workerAnswering([TIME_PURGE_BATCH, 3]);
    const counts = await securityIncidentsRetentionPart().run({
      database: pool.database,
      logger: recordingLogger(),
    });
    expect(counts).toEqual({ incidents: TIME_PURGE_BATCH + 3 });
    expect(pool.transactions()).toBe(2);
    for (const { sql, params } of pool.deletes) {
      expect(sql).toBe(
        'DELETE FROM "security_incidents" WHERE "id" IN ( SELECT "id" FROM "security_incidents" t ' +
          "WHERE t.status IN ('resolved', 'post_mortem') AND t.resolved_at < now() - " +
          "make_interval(years => $1::int) AND NOT has_legal_hold('security_incident', t.id) " +
          'LIMIT $2) RETURNING 1',
      );
      expect(params).toEqual([SECURITY_INCIDENT_YEARS, TIME_PURGE_BATCH]);
    }
  });
});

describe('retention.purge: help votes in the support part (GAP-MOD14-17)', () => {
  test('MOD-14\'s "support.closed" also enforces the help_article_votes rule, 24 months after the vote, member votes under a legal hold kept', async () => {
    const part = supportRetentionPart();
    expect([part.name, part.owner, part.rules]).toEqual([
      'support.closed',
      'MOD-14',
      ['support', 'help_article_votes'],
    ]);
    expect(HELP_VOTE_MONTHS).toBe(24);
    const pool = workerAnswering([0, 0, 3]);
    const counts = await part.run({ database: pool.database, logger: recordingLogger() });
    expect(counts).toEqual({ tickets: 0, feedback: 0, help_votes: 3 });
    const votes = pool.deletes.find((d) => d.sql.startsWith('DELETE FROM "help_article_votes"'));
    expect(votes).toEqual({
      sql:
        'DELETE FROM "help_article_votes" WHERE "id" IN ( SELECT "id" FROM "help_article_votes" t ' +
        "WHERE t.created_at < now() - make_interval(months => $1::int) AND (t.user_id IS NULL OR NOT has_legal_hold('user', t.user_id)) " +
        'LIMIT $2) RETURNING 1',
      params: [HELP_VOTE_MONTHS, TIME_PURGE_BATCH],
    });
  });
});
