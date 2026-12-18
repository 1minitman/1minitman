import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0204_report_evidence_retention.sql (MOD-16-WRK-03, P-0652; TRX-433): the key
// `retention.report_evidence_months` is seeded at 12 months, bounded 1 to 12 (an admin may shorten
// the retention, never extend it past 12 months: GAP-MOD16-47), not public, in the privacy
// group. The bounds are enforced where every remote_config range is, by the admin config rules
// (apps/api `remoteValueProblem`, MOD-02 rule 4), not by a database CHECK; the worker's part
// refuses a stored value outside them (apps/worker `report-evidence.test.ts`).

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0204 · the report-evidence retention key', () => {
  test('retention.report_evidence_months: 12, an int bounded 1..12, in months, privacy, not public', async () => {
    const [key] = await owner<
      {
        value: unknown;
        type: string;
        public: boolean;
        min: string;
        max: string;
        unit: string;
        group: string;
        permission: string;
        source: string;
      }[]
    >`
      SELECT value, value_type AS type, is_public AS public, min_value::text AS min,
             max_value::text AS max, unit, group_key AS group, permission_key AS permission,
             source_ref AS source
        FROM remote_config WHERE key = 'retention.report_evidence_months'`;
    expect(key).toEqual({
      value: 12,
      type: 'int',
      public: false,
      min: '1',
      max: '12',
      unit: 'months',
      group: 'privacy',
      permission: 'config.remote',
      source: 'TRX-433; DB-06',
    });
  });
});
