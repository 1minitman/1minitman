import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0254_billing_subscription_actions.sql (P-0875; TRX-077, TRX-650; GAP-MOD10-03;
// coordinator rulings of 23 Dec 2026): `billing.subscriptions` is sensitive with a reason and a
// step-up, no approval, held by `finance` and `super_admin` of the system roles; a subscription's
// pause may be an admin's and its cancel an admin's request, beside the earlier values (the
// worker's hand-off tests write them); and the file runs twice.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0254_billing_subscription_actions.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0254: A19 subscription actions', () => {
  test('the permission: its flags and the two system roles that hold it; a second run changes nothing', async () => {
    await owner.begin(async (tx) => {
      await tx.unsafe(MIGRATION);
      await tx.savepoint((sp) => sp`SELECT 1`);
    });
    const [permission] = await owner<
      { domain: string; sensitive: boolean; reason: boolean; approval: boolean; reauth: boolean }[]
    >`
      SELECT domain, is_sensitive AS sensitive, requires_reason AS reason,
             requires_approval AS approval, requires_reauth AS reauth
        FROM admin_permissions WHERE key = 'billing.subscriptions'`;
    expect(permission).toEqual({
      domain: 'billing',
      sensitive: true,
      reason: true,
      approval: false,
      reauth: true,
    });
    const holders = await owner<{ key: string }[]>`
      SELECT r.key FROM admin_role_permissions rp JOIN admin_roles r ON r.id = rp.role_id
       WHERE rp.permission_key = 'billing.subscriptions' AND r.is_system ORDER BY r.key`;
    expect(holders.map((h) => h.key)).toEqual(['finance', 'super_admin']);
  });

  test("the CHECKs: an admin's pause and an admin's cancel reason join the earlier values; the old checks are gone", async () => {
    const checks = await owner<{ name: string; def: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'subscriptions'::regclass AND contype = 'c'
         AND pg_get_constraintdef(oid) ~ '(paused_reason|cancel_reason)'
       ORDER BY conname`;
    const values = (def: string) => [...def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
    expect(checks.map((c) => ({ name: c.name, values: values(c.def) }))).toEqual([
      {
        name: 'ck_subscriptions_cancel_reason',
        values: [
          'cost',
          'met',
          'few',
          'break',
          'unsafe',
          'other',
          'billing_error',
          'deletion',
          'admin_request',
        ],
      },
      {
        name: 'ck_subscriptions_cancel_reasons',
        values: [
          'cost',
          'met',
          'few',
          'break',
          'unsafe',
          'other',
          'billing_error',
          'deletion',
          'admin_request',
        ],
      },
      { name: 'ck_subscriptions_paused_reason', values: ['suspension', 'store_pause', 'admin'] },
    ]);
  });
});
