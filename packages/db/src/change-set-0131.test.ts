import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0131_billing_change_approvals.sql (MOD-10-API-10c, P-0528, TRX-311): the A21
// executors are idempotent on their approval. A price version names its approval, once; the matrix
// executor claims its approval through claim_matrix_approval(), which answers false the second
// time. The routes are proved in apps/api's admin-billing.integration.test.ts.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0131: A21 changes idempotent on their approval', () => {
  test('prices.approval_id is unique among the versions that name one', async () => {
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'uq_prices_approval'`;
    expect(index!.def).toContain('UNIQUE');
    expect(index!.def).toContain('WHERE (approval_id IS NOT NULL)');
  });

  test('claim_matrix_approval: true once, then false for the same approval; a missing one is refused', async () => {
    const [before] = await owner<{ last: string | null; version: number }[]>`
      SELECT last_approval_id::text AS last, version::int AS version FROM entitlement_matrix_version`;
    const id = crypto.randomUUID();
    try {
      await owner.begin(async (tx) => {
        // The approval row the claim points at (a foreign key).
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`INSERT INTO admin_approvals (id, permission_key, action, target_type, payload, reason,
                                              requested_by)
                 VALUES (${id}::uuid, 'plans.manage', 'billing.matrix.update', 'role_entitlements',
                         '{}'::jsonb, 'claim test', ${crypto.randomUUID()}::uuid)`;
      });
      const [first] = await owner<
        { fresh: boolean }[]
      >`SELECT claim_matrix_approval(${id}::uuid) AS fresh`;
      const [second] = await owner<
        { fresh: boolean }[]
      >`SELECT claim_matrix_approval(${id}::uuid) AS fresh`;
      expect([first!.fresh, second!.fresh]).toEqual([true, false]);
      const [after] = await owner<{ version: number }[]>`
        SELECT version::int AS version FROM entitlement_matrix_version`;
      // The claim records the approval; it never raises the version (only role_entitlements does).
      expect(after!.version).toBe(before!.version);
      const refused = await owner`SELECT claim_matrix_approval(NULL)`.catch(
        (e: { code?: string }) => e.code,
      );
      expect(refused).toBe('22004');
    } finally {
      await owner`UPDATE entitlement_matrix_version SET last_approval_id = ${before!.last}::uuid`;
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM admin_approvals WHERE id = ${id}::uuid`;
      });
    }
  });

  test('only the admin login may claim', async () => {
    const rows = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, 'claim_matrix_approval(uuid)', 'EXECUTE') AS ok
        FROM unnest(ARRAY['app_admin_api', 'app_api', 'app_worker']) AS r ORDER BY r`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { role: 'app_admin_api', ok: true },
      { role: 'app_api', ok: false },
      { role: 'app_worker', ok: false },
    ]);
  });
});
