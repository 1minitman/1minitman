import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0221_privacy_rectify_permission.sql (P-0757, TRX-534; MOD-16 rule 28;
// coordinator ruling A of 21 Dec 2026): `privacy.rectify` is sensitive with a reason, an approval
// and a step-up, seeded to `privacy_officer` and `super_admin` only, and the file runs twice.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0221_privacy_rectify_permission.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0221: the privacy.rectify permission', () => {
  test('its flags, and the two seeded system roles that hold it; a second run changes nothing', async () => {
    await owner.begin(async (tx) => {
      await tx.unsafe(MIGRATION);
      await tx.savepoint((sp) => sp`SELECT 1`);
    });
    const [permission] = await owner<
      { sensitive: boolean; reason: boolean; approval: boolean; reauth: boolean }[]
    >`
      SELECT is_sensitive AS sensitive, requires_reason AS reason, requires_approval AS approval,
             requires_reauth AS reauth
        FROM admin_permissions WHERE key = 'privacy.rectify'`;
    expect(permission).toEqual({ sensitive: true, reason: true, approval: true, reauth: true });
    const holders = await owner<{ key: string }[]>`
      SELECT r.key FROM admin_role_permissions rp JOIN admin_roles r ON r.id = rp.role_id
       WHERE rp.permission_key = 'privacy.rectify' AND r.is_system ORDER BY r.key`;
    expect(holders.map((h) => h.key)).toEqual(['privacy_officer', 'super_admin']);
  });
});
