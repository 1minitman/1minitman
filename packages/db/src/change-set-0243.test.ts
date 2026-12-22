import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0243_network_reads.sql (P-0844, TRX-618, MOD-17-API-03a) on a real database:
// `network.max_range_days` is seeded server-only at 31 days within 1 to 90, and the prefix join of
// `GET /network/top` (`risk_ips.ip <<= prefix`) is served by the new GiST index, not a scan of the
// table. The plan is read with sequential scans off, in a transaction rolled back, because the
// table is empty until a writer exists and the planner would otherwise pick a scan of nothing.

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

describe.skipIf(!ready)('migration 0243: the network reads', () => {
  test('network.max_range_days is seeded server-only: 31 days, bounded 1 to 90, in the network group', async () => {
    const [row] = await owner<
      {
        value: unknown;
        value_type: string;
        is_public: boolean;
        min_value: string;
        max_value: string;
        unit: string;
        group_key: string;
      }[]
    >`SELECT value, value_type, is_public, min_value::text AS min_value, max_value::text AS max_value,
             unit, group_key
        FROM remote_config WHERE key = 'network.max_range_days'`;
    expect(row).toEqual({
      value: 31,
      value_type: 'int',
      is_public: false,
      min_value: '1',
      max_value: '90',
      unit: 'days',
      group_key: 'network',
    });
  });

  test('the prefix join to risk_ips uses the GiST index idx_risk_ips_ip_gist', async () => {
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'idx_risk_ips_ip_gist'`;
    expect(index?.def).toContain('USING gist (ip inet_ops)');
    const plan = await owner.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      const rows = await tx<{ 'QUERY PLAN': string }[]>`
        EXPLAIN SELECT count(*) FROM risk_ips i WHERE i.ip <<= '192.0.2.0/24'::cidr`;
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('idx_risk_ips_ip_gist');
    expect(plan).not.toContain('Seq Scan');
  });
});
