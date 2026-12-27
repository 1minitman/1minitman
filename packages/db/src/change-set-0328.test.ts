import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0328_slo_and_ops_alerts.sql (P-1089, TRX-865): the two catalogue jobs
// (`slo.evaluate`, `ops.checks`), and the 26 keys of the coordinator's rulings of 26 Dec 2026,
// P-1099's included, each seeded with its ruled value and bounds, none public. A second run in a
// transaction that is rolled back changes nothing, and keeps a value an editor set.

const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end({ timeout: 5 }));

const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0328_slo_and_ops_alerts.sql'),
  'utf8',
);

class Rollback extends Error {}
const rolledBack = async <T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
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

/** key → [value, value_type, min, max, unit, group_key] */
const KEYS: Record<string, [number, string, string, string, string, string]> = {
  'alerts.slo.availability_target_pct': [99.9, 'number', '90', '99.999', 'percent', 'alerts'],
  'alerts.slo.min_requests': [50, 'int', '1', '1000000', 'requests', 'alerts'],
  'alerts.slo.window_days': [30, 'int', '1', '90', 'days', 'alerts'],
  'alerts.slo.fast_burn_rate': [14.4, 'number', '1', '1000', 'times', 'alerts'],
  'alerts.slo.fast_long_minutes': [60, 'int', '5', '1440', 'minutes', 'alerts'],
  'alerts.slo.fast_short_minutes': [5, 'int', '1', '240', 'minutes', 'alerts'],
  'alerts.slo.slow_burn_rate': [6, 'number', '1', '1000', 'times', 'alerts'],
  'alerts.slo.slow_long_minutes': [360, 'int', '5', '1440', 'minutes', 'alerts'],
  'alerts.slo.slow_short_minutes': [30, 'int', '1', '240', 'minutes', 'alerts'],
  'alerts.error_spike.window_minutes': [5, 'int', '1', '60', 'minutes', 'alerts'],
  'alerts.error_spike.min_requests': [50, 'int', '1', '1000000', 'requests', 'alerts'],
  'alerts.error_spike.rate_pct': [2, 'number', '0.01', '100', 'percent', 'alerts'],
  'alerts.error_spike.baseline_multiplier': [3, 'number', '1', '100', 'times', 'alerts'],
  'alerts.error_spike.baseline_minutes': [60, 'int', '5', '1440', 'minutes', 'alerts'],
  'safety.escalate_stale_minutes': [3, 'int', '2', '60', 'minutes', 'safety'],
  'alerts.latency.read_p95_ms': [200, 'int', '10', '60000', 'ms', 'alerts'],
  'alerts.latency.write_p95_ms': [400, 'int', '10', '60000', 'ms', 'alerts'],
  'alerts.latency.deck_p95_ms': [300, 'int', '10', '60000', 'ms', 'alerts'],
  'alerts.latency.default_p95_ms': [1000, 'int', '10', '60000', 'ms', 'alerts'],
  'alerts.latency.window_minutes': [15, 'int', '1', '240', 'minutes', 'alerts'],
  'alerts.badge_sla.at_risk_pct': [80, 'int', '1', '99', 'percent', 'alerts'],
  'alerts.notification_failures.rate_pct': [5, 'number', '0.1', '100', 'percent', 'alerts'],
  'alerts.notification_failures.window_minutes': [15, 'int', '1', '1440', 'minutes', 'alerts'],
  'alerts.notification_failures.min_sends': [20, 'int', '1', '1000000', 'sends', 'alerts'],
  'alerts.webhook_signatures.min_invalid': [10, 'int', '1', '100000', 'events', 'alerts'],
  'alerts.webhook_signatures.window_minutes': [10, 'int', '1', '1440', 'minutes', 'alerts'],
};
const NAMES = Object.keys(KEYS).sort();

type KeyRow = {
  key: string;
  value: unknown;
  value_type: string;
  min: string;
  max: string;
  unit: string;
  group_key: string;
  is_public: boolean;
  source_ref: string;
  description: string;
};
const keyRows = (sql: typeof owner | postgres.TransactionSql) =>
  sql<KeyRow[]>`
    SELECT key, value, value_type, min_value::text AS min, max_value::text AS max, unit, group_key,
           is_public, source_ref, description
      FROM remote_config WHERE key = ANY(${NAMES}) ORDER BY key`;

const JOBS = `
  SELECT name, schedule, cron, module, run_now_allowed, is_destructive, is_active, source_ref
    FROM worker_jobs WHERE name IN ('slo.evaluate', 'ops.checks') ORDER BY name`;

describe.skipIf(!ready)('0328 · SLO and ops alerts (P-1089)', () => {
  test('the 26 keys: ruled values and bounds, each value within them, none public', async () => {
    const rows = await keyRows(owner);
    expect(rows.map((row) => row.key)).toEqual(NAMES);
    for (const row of rows) {
      const [value, type, min, max, unit, group] = KEYS[row.key]!;
      const { description, ...rest } = row;
      expect(rest).toEqual({
        key: row.key,
        value,
        value_type: type,
        min,
        max,
        unit,
        group_key: group,
        is_public: false,
        source_ref: 'TRX-865',
      });
      expect(value).toBeGreaterThanOrEqual(Number(min));
      expect(value).toBeLessThanOrEqual(Number(max));
      if (type === 'int') expect(Number.isInteger(value)).toBe(true);
      expect(description.length).toBeGreaterThan(20);
    }
  });

  test('the two jobs: A31, every minute and every 5 minutes, runnable on demand, not destructive', async () => {
    const rows = (await owner.unsafe(JOBS)) as unknown as Record<string, unknown>[];
    expect(rows.map((row) => ({ ...row }))).toEqual([
      {
        name: 'ops.checks',
        schedule: 'every 5 minutes',
        cron: '*/5 * * * *',
        module: 'A31',
        run_now_allowed: true,
        is_destructive: false,
        is_active: true,
        source_ref: 'P-1089, TRX-865',
      },
      {
        name: 'slo.evaluate',
        schedule: 'every minute',
        cron: '* * * * *',
        module: 'A31',
        run_now_allowed: true,
        is_destructive: false,
        is_active: true,
        source_ref: 'P-1089, TRX-865',
      },
    ]);
  });

  test('a second run changes nothing: an edited value and a switched-off job are kept', async () => {
    const out = await rolledBack(async (tx) => {
      // Not production: the four-eyes trigger lets the owner edit here.
      await tx`UPDATE remote_config SET value = '7'::jsonb WHERE key = 'alerts.slo.fast_short_minutes'`;
      await tx`UPDATE worker_jobs SET is_active = false WHERE name = 'ops.checks'`;
      const before = { keys: [...(await keyRows(tx))], jobs: [...(await tx.unsafe(JOBS))] };
      await tx.unsafe(MIGRATION).simple();
      const after = { keys: [...(await keyRows(tx))], jobs: [...(await tx.unsafe(JOBS))] };
      return { before, after };
    });
    expect(out.after).toEqual(out.before);
    expect(out.after.keys.find((row) => row.key === 'alerts.slo.fast_short_minutes')?.value).toBe(
      7,
    );
    expect(out.after.jobs.find((row) => row.name === 'ops.checks')?.is_active).toBe(false);
  });
});
