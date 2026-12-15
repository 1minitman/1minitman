import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0118_member_billing_reads.sql and its roles.sql bounds (MOD-10-API-05a, P-0510,
// TRX-298; GAP-MOD10-33): row-level security with one own-rows SELECT policy on each of the six
// billing tables a member reads, no member write policy, the member API's column bounds, and
// invoice_pdf_key() for the member API alone. The behaviour through the member connection is in
// apps/api's member-billing.integration.test.ts.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const TABLES = [
  'subscriptions',
  'subscription_events',
  'transactions',
  'invoices',
  'payment_methods',
  'trials',
] as const;

describe.skipIf(!ready)('migration 0118: members read their own billing rows', () => {
  test('row-level security on the six tables, one SELECT policy each, no write policy', async () => {
    const rows = await owner<{ table: string; rls: boolean; policies: string[] }[]>`
      SELECT c.relname AS table, c.relrowsecurity AS rls,
             coalesce(array_agg(p.cmd::text ORDER BY p.policyname) FILTER (WHERE p.policyname IS NOT NULL), '{}') AS policies
        FROM pg_class c LEFT JOIN pg_policies p ON p.tablename = c.relname AND p.schemaname = 'public'
       WHERE c.relname = ANY(${[...TABLES]}) AND c.relnamespace = 'public'::regnamespace
       GROUP BY c.relname, c.relrowsecurity ORDER BY c.relname`;
    expect([...rows]).toEqual(
      [...TABLES].sort().map((table) => ({ table, rls: true, policies: ['SELECT'] })),
    );
  });

  test('the member API has no write grant on the six tables; the worker and the admin API keep theirs', async () => {
    for (const table of TABLES) {
      for (const privilege of ['INSERT', 'UPDATE', 'DELETE']) {
        const rows = await owner<{ role: string; ok: boolean }[]>`
          SELECT r AS role, has_table_privilege(r, ${`public.${table}`}, ${privilege}) AS ok
            FROM unnest(ARRAY['app_api', 'app_worker', 'app_admin_api']) AS r ORDER BY r`;
        expect({ table, privilege, rows: [...rows] }).toEqual({
          table,
          privilege,
          rows: [
            { role: 'app_admin_api', ok: true },
            { role: 'app_api', ok: false },
            { role: 'app_worker', ok: true },
          ],
        });
      }
    }
  });

  test("each policy is the member's own rows", async () => {
    const rows = await owner<{ table: string; qual: string }[]>`
      SELECT tablename AS table, qual FROM pg_policies
       WHERE schemaname = 'public' AND tablename = ANY(${[...TABLES]})`;
    for (const { table, qual } of rows) {
      expect(qual).toContain('app_current_user_id()');
      if (table !== 'subscription_events') expect(qual).toContain('user_id');
    }
  });

  test('the member API reads no vendor reference, hash, fee, device or payload', async () => {
    const refused: [string, string][] = [
      ['subscriptions', 'provider_subscription_id'],
      ['subscriptions', 'original_transaction_id'],
      ['transactions', 'provider_transaction_id'],
      ['transactions', 'fee_usd_cents'],
      ['transactions', 'device_id'],
      ['transactions', 'ip_country'],
      ['invoices', 'provider_invoice_id'],
      ['invoices', 'pdf_storage_key'],
      ['payment_methods', 'provider_token_ref'],
      ['trials', 'identity_key_hash'],
      ['subscription_events', 'webhook_event_id'],
      ['subscription_events', 'details'],
      ['billing_customers', 'provider_customer_id'],
      ['billing_customers', 'id'],
    ];
    for (const [table, column] of refused) {
      const [row] = await owner<{ ok: boolean }[]>`
        SELECT has_column_privilege('app_api', ${`public.${table}`}, ${column}, 'SELECT') AS ok`;
      expect({ table, column, ok: row!.ok }).toEqual({ table, column, ok: false });
    }
    const allowed: [string, string][] = [
      ['subscriptions', 'status'],
      ['transactions', 'amount_usd_cents'],
      ['transactions', 'idempotency_key'],
      ['invoices', 'number'],
      ['payment_methods', 'card_last4'],
      ['trials', 'ends_at'],
    ];
    for (const [table, column] of allowed) {
      const [row] = await owner<{ ok: boolean }[]>`
        SELECT has_column_privilege('app_api', ${`public.${table}`}, ${column}, 'SELECT') AS ok`;
      expect({ table, column, ok: row!.ok }).toEqual({ table, column, ok: true });
    }
    // 0118 takes nothing from the worker or the admin API: the worker keeps the token reference;
    // the admin API reads the card's descriptive columns but never the token reference, which #447's
    // M6 bound (migration 0080, roles.sql) withholds from it.
    const others: [string, string, boolean][] = [
      ['app_worker', 'provider_token_ref', true],
      ['app_worker', 'card_brand', true],
      ['app_admin_api', 'card_brand', true],
      ['app_admin_api', 'provider_token_ref', false],
    ];
    for (const [role, column, ok] of others) {
      const [row] = await owner<{ ok: boolean }[]>`
        SELECT has_column_privilege(${role}, 'public.payment_methods', ${column}, 'SELECT') AS ok`;
      expect({ role, column, ok: row!.ok }).toEqual({ role, column, ok });
    }
  });

  test('invoice_pdf_key: a definer with a pinned search path, for the member API only', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE oid = 'invoice_pdf_key(uuid)'::regprocedure`;
    expect(fn).toEqual({ definer: true, config: ['search_path=public, pg_temp'] });
    const roles = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, 'invoice_pdf_key(uuid)', 'EXECUTE') AS ok
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker', 'app_readonly']) AS r ORDER BY r`;
    const [sandbox] = await owner<{ api: boolean; worker: boolean; public: boolean }[]>`
      SELECT has_function_privilege('app_api', 'record_sandbox_badge_purchase(uuid, uuid)', 'EXECUTE') AS api,
             has_function_privilege('app_worker', 'record_sandbox_badge_purchase(uuid, uuid)', 'EXECUTE') AS worker,
             has_function_privilege('public', 'record_sandbox_badge_purchase(uuid, uuid)', 'EXECUTE') AS public`;
    expect(sandbox).toEqual({ api: true, worker: false, public: false });
    expect([...roles]).toEqual([
      { role: 'app_admin_api', ok: false },
      { role: 'app_api', ok: true },
      { role: 'app_readonly', ok: false },
      { role: 'app_worker', ok: false },
    ]);
  });
});
