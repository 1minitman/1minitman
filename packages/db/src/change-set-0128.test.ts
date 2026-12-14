import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0128_billing_reconcile_permission.sql (MOD-10-API-10b, P-0524, TRX-311): the
// permission `billing.reconcile`, a reason required and no approval, held by `super_admin` alone
// until the owner assigns it to finance roles. The route is proved in apps/api's
// admin-billing.integration.test.ts.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0128: billing.reconcile', () => {
  test('a reason-required permission, no approval, no re-authentication', async () => {
    const [row] = await owner<
      { domain: string; reason: boolean; approval: boolean; reauth: boolean; sensitive: boolean }[]
    >`
      SELECT domain, requires_reason AS reason, requires_approval AS approval,
             requires_reauth AS reauth, is_sensitive AS sensitive
        FROM admin_permissions WHERE key = 'billing.reconcile'`;
    expect({ ...row }).toEqual({
      domain: 'billing',
      reason: true,
      approval: false,
      reauth: false,
      sensitive: false,
    });
  });

  test('only super_admin holds it among the seeded roles (the owner widens it)', async () => {
    const roles = await owner<{ key: string }[]>`
      SELECT r.key FROM admin_role_permissions rp JOIN admin_roles r ON r.id = rp.role_id
       WHERE rp.permission_key = 'billing.reconcile' AND r.key NOT LIKE 't\\_%'
       ORDER BY r.key`;
    expect(roles.map((r) => r.key)).toEqual(['super_admin']);
  });
});
