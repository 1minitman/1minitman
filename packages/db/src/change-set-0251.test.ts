import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0251_chargeback_case_sla.sql (P-0870, TRX-645, MOD-10 rule 23): the chargeback
// review case's SLA key, proposed at 24 hours (GAP-MOD10-102), private, bounded and in the
// billing group.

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

describe.skipIf(!ready)('migration 0251: the chargeback review case SLA', () => {
  test('billing.chargeback_case_sla_minutes: 1440 minutes, private, 15..10080, billing group', async () => {
    const [row] = await owner<
      {
        value: unknown;
        value_type: string;
        is_public: boolean;
        min_value: string;
        max_value: string;
        unit: string;
        group_key: string;
        source_ref: string;
      }[]
    >`
      SELECT value, value_type::text AS value_type, is_public, min_value::text AS min_value,
             max_value::text AS max_value, unit, group_key, source_ref
        FROM remote_config WHERE key = 'billing.chargeback_case_sla_minutes'`;
    expect(row).toMatchObject({
      value: 1440,
      value_type: 'int',
      is_public: false,
      unit: 'minutes',
      group_key: 'billing',
    });
    expect([Number(row!.min_value), Number(row!.max_value)]).toEqual([15, 10080]);
    expect(row!.source_ref).toContain('GAP-MOD10-102');
  });
});
