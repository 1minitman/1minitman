import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0252_content_finance_signoff.sql (P-0855, TRX-629; MOD-15 rule 17; coordinator
// rulings Q5 and (a) of 23 Dec 2026): `content.finance_signoff` takes a reason, no approval and no
// step-up; of the system roles only `super_admin` holds it (rule 25; the owner grants it to the
// finance signer), and the file runs twice.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0252_content_finance_signoff.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0252: the content.finance_signoff permission', () => {
  test('its flags; only super_admin of the system roles holds it; a second run changes nothing', async () => {
    await owner.begin(async (tx) => {
      await tx.unsafe(MIGRATION);
      await tx.savepoint((sp) => sp`SELECT 1`);
    });
    const [permission] = await owner<
      {
        domain: string;
        sensitive: boolean;
        reason: boolean;
        approval: boolean;
        reauth: boolean;
      }[]
    >`
      SELECT domain, is_sensitive AS sensitive, requires_reason AS reason,
             requires_approval AS approval, requires_reauth AS reauth
        FROM admin_permissions WHERE key = 'content.finance_signoff'`;
    expect(permission).toEqual({
      domain: 'content',
      sensitive: false,
      reason: true,
      approval: false,
      reauth: false,
    });
    const holders = await owner<{ key: string }[]>`
      SELECT r.key FROM admin_role_permissions rp JOIN admin_roles r ON r.id = rp.role_id
       WHERE rp.permission_key = 'content.finance_signoff' AND r.is_system ORDER BY r.key`;
    expect(holders.map((h) => h.key)).toEqual(['super_admin']);
  });
});
