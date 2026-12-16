import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Migration 0107 (MOD-09-API-09, P-0498; TRX-287): the A17 test-panel policy, and the rule list
// view, read with the reader's own rights, by the admin API only.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

describe.skipIf(!ready)('migration 0107: the A17 test policy and the rule list view', () => {
  const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
  afterAll(() => owner.end());

  test('GAP-MOD09-62: admin.abuse_rule_test, 30 a minute per admin, no lockout', async () => {
    const [policy] = await owner<Record<string, unknown>[]>`
      SELECT scope, max_requests, window_seconds, lockout_seconds, is_active
        FROM rate_limit_policies WHERE key = 'admin.abuse_rule_test'`;
    expect(policy).toEqual({
      scope: 'account',
      max_requests: 30,
      window_seconds: 60,
      lockout_seconds: null,
      is_active: true,
    });
  });

  test('the view runs with the reader’s rights (security_invoker)', async () => {
    const [view] = await owner<{ options: string[] | null }[]>`
      SELECT reloptions AS options FROM pg_class
       WHERE oid = 'v_abuse_rules_admin'::regclass AND relkind = 'v'`;
    expect(view?.options).toContain('security_invoker=true');
  });

  test('only the admin API reads it; nobody writes through it', async () => {
    const rights = await owner<{ role: string; privilege: string; held: boolean }[]>`
      SELECT r.role, p.privilege,
             has_table_privilege(r.role, 'v_abuse_rules_admin', p.privilege) AS held
        FROM (VALUES ('app_api'), ('app_admin_api'), ('app_worker')) r(role),
             (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) p(privilege)
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role)
       ORDER BY 1, 2`;
    expect(rights.filter((r) => r.held).map((r) => `${r.role} ${r.privilege}`)).toEqual([
      'app_admin_api SELECT',
    ]);
  });
});
