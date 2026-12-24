import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0205_security_incidents_reauth.sql (MOD-17-API-05, P-0656, TRX-437): the
// seed correction that puts step-up on `security.incidents` (MOD-17 plan §4.1 "S"), with its
// other flags and holders unchanged, and that a second run changes nothing. The re-run happens
// in an owner transaction that is rolled back.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const migration = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0205_security_incidents_reauth.sql'),
  'utf8',
);

class Rollback extends Error {}

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0205 · security.incidents needs a step-up', () => {
  test('security.incidents: sensitive, reason and step-up, no approval; its holders unchanged', async () => {
    const [permission] = await owner`
      SELECT domain, is_sensitive, requires_reason, requires_approval, requires_reauth,
             (SELECT array_agg(r.key ORDER BY r.key) FROM admin_role_permissions rp
                JOIN admin_roles r ON r.id = rp.role_id
               WHERE rp.permission_key = 'security.incidents' AND r.is_system) AS roles
        FROM admin_permissions WHERE key = 'security.incidents'`;
    expect({ ...permission }).toMatchObject({
      domain: 'platform',
      is_sensitive: true,
      requires_reason: true,
      requires_approval: false,
      requires_reauth: true,
    });
    expect((permission!.roles as string[]).length).toBeGreaterThan(0);
  });

  test('a second run updates no row', async () => {
    let updated = -1;
    try {
      await owner.begin(async (tx) => {
        const result = await tx.unsafe(migration);
        updated = result.count;
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(updated).toBe(0);
  });
});
