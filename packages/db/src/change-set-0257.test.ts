import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0257_payouts_import.sql (P-0876, TRX-651, GAP-MOD10-04): the permission
// `billing.payouts.import` (sensitive, a reason required, no approval), held by `super_admin` alone
// until the owner assigns it, and the import's row cap. The routes are proved in apps/api's
// admin-billing.integration.test.ts.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0257: the payouts import', () => {
  test('billing.payouts.import: sensitive, a reason required, no approval, no re-authentication', async () => {
    const [row] = await owner<
      { domain: string; reason: boolean; approval: boolean; reauth: boolean; sensitive: boolean }[]
    >`
      SELECT domain, requires_reason AS reason, requires_approval AS approval,
             requires_reauth AS reauth, is_sensitive AS sensitive
        FROM admin_permissions WHERE key = 'billing.payouts.import'`;
    expect({ ...row }).toEqual({
      domain: 'billing',
      reason: true,
      approval: false,
      reauth: false,
      sensitive: true,
    });
  });

  test('only super_admin holds it among the seeded roles (the owner widens it)', async () => {
    const roles = await owner<{ key: string }[]>`
      SELECT r.key FROM admin_role_permissions rp JOIN admin_roles r ON r.id = rp.role_id
       WHERE rp.permission_key = 'billing.payouts.import' AND r.key NOT LIKE 't\\_%'
       ORDER BY r.key`;
    expect(roles.map((r) => r.key)).toEqual(['super_admin']);
  });

  test('billing.payouts_import_max_rows: 5000 rows, 1..50000, private, billing group', async () => {
    const [row] = await owner<
      { value: unknown; min: string; max: string; pub: boolean; unit: string; group: string }[]
    >`
      SELECT value, min_value::text AS min, max_value::text AS max, is_public AS pub, unit,
             group_key AS group
        FROM remote_config WHERE key = 'billing.payouts_import_max_rows'`;
    expect([
      row!.value,
      Number(row!.min),
      Number(row!.max),
      row!.pub,
      row!.unit,
      row!.group,
    ]).toEqual([5000, 1, 50000, false, 'rows', 'billing']);
  });
});
