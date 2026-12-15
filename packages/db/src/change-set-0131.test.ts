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

  test('a second price version naming the same approval is refused (23505); versions without one are not', async () => {
    const approval = crypto.randomUUID();
    const rolledBack = new Error('rolled back');
    const copy = (tx: postgres.TransactionSql, version: number, approvalId: string | null) => tx`
      INSERT INTO prices (product_id, version, provider, provider_product_id, amount_usd_cents,
                          interval, valid_from, valid_to, is_active, approval_id)
      SELECT product_id, ${version}, provider, provider_product_id || '-p0528', amount_usd_cents,
             interval, now() - interval '2 days', now() - interval '1 day', false,
             ${approvalId}::uuid
        FROM prices ORDER BY id LIMIT 1`;
    const outcome = await owner
      .begin(async (tx) => {
        // The approval it names is not needed for the index: foreign keys are off here only.
        await tx`SET LOCAL session_replication_role = replica`;
        await copy(tx, 901, null);
        await copy(tx, 902, null);
        await copy(tx, 903, approval);
        const second = await tx
          .savepoint((sp) => copy(sp, 904, approval))
          .then(() => 'inserted')
          .catch((e: { code?: string }) => e.code);
        expect(second).toBe('23505');
        throw rolledBack;
      })
      .catch((e: unknown) => e);
    expect(outcome).toBe(rolledBack);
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
