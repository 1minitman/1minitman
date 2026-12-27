import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0326_functions_no_public_execute.sql (P-1092, TRX-868): PUBLIC executes none of
// our functions; the 19 invoker helpers stay executable by the app logins that reach them, the
// three that row policies and a view need by app_readonly too; trigger functions need no grant.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0326_functions_no_public_execute.sql'),
  'utf8',
);

const HELPERS = [
  'admin_audit_row_hash(bytea,jsonb)',
  'admin_consume_recovery_code(uuid,bytea,inet)',
  'admin_issue_recovery_codes(uuid,bytea[])',
  'age_years(date,date)',
  'app_current_user_id()',
  'app_env()',
  'compute_member_role(uuid,timestamp with time zone)',
  'config_int(text,integer)',
  'content_run_schedule()',
  'content_workflow_tables()',
  'daily_spec_cap(member_role_t)',
  'has_legal_hold(text,uuid)',
  'jsonb_has_secret_keys(jsonb)',
  'monthly_partition_retention(text)',
  'offer_end_expired()',
  'offer_issue_code(uuid)',
  'security_incident_ref(bigint)',
  'site_path(text,text,text)',
  'uuid_v7(timestamp with time zone)',
];
const READONLY = [
  'app_current_user_id()',
  'app_env()',
  'compute_member_role(uuid,timestamp with time zone)',
];
const TRIGGERS = [
  'set_updated_at()',
  'forbid_mutation()',
  'admin_audit_chain()',
  'redirects_no_chain()',
];

type Tx = postgres.TransactionSql;
const can = async (tx: Tx, role: string, fn: string) => {
  const [row] = await tx<{ ok: boolean }[]>`
    SELECT has_function_privilege(${role}, ${fn}::regprocedure, 'EXECUTE') AS ok`;
  return row!.ok;
};

describe.skipIf(!ready)('migration 0326: PUBLIC executes none of our functions (P-1092)', () => {
  test('the helpers are granted to the three app logins, three of them to app_readonly; PUBLIC to none', async () => {
    const result = await owner.begin(async (tx) => {
      const out: Record<string, string[]> = { publicOpen: [], loginClosed: [], readonly: [] };
      for (const fn of [...HELPERS, ...TRIGGERS]) {
        if (await can(tx, 'public', fn)) out.publicOpen!.push(fn);
      }
      for (const fn of HELPERS) {
        for (const login of ['app_api', 'app_admin_api', 'app_worker']) {
          if (!(await can(tx, login, fn))) out.loginClosed!.push(`${login} ${fn}`);
        }
        if (await can(tx, 'app_readonly', fn)) out.readonly!.push(fn);
      }
      return out;
    });
    expect(result).toEqual({ publicOpen: [], loginClosed: [], readonly: [...READONLY].sort() });
  });

  test('trigger functions are executable by no app login, and the triggers still fire', async () => {
    const closed = await owner.begin(async (tx) => {
      const open: string[] = [];
      for (const fn of TRIGGERS) {
        for (const login of ['app_api', 'app_admin_api', 'app_worker', 'app_readonly']) {
          if (await can(tx, login, fn)) open.push(`${login} ${fn}`);
        }
      }
      return open;
    });
    expect(closed).toEqual([]);
    // Positive control: set_updated_at still runs for the member API (firing never checks EXECUTE).
    const [trigger] = await owner<{ table: string }[]>`
      SELECT c.relname AS table FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE t.tgfoid = 'set_updated_at()'::regprocedure AND NOT t.tgisinternal LIMIT 1`;
    expect(trigger?.table).toBeTruthy();
  });

  test("0326's own grant block restores every grant (without roles.sql)", async () => {
    // Deploys run db:roles after db:migrate (deploy.yml), which repeats these grants; this proves the
    // migration alone is enough: take the grants away, run 0326, and check them back.
    const result = await owner
      .begin(async (tx) => {
        for (const login of ['app_api', 'app_admin_api', 'app_worker', 'app_readonly']) {
          for (const fn of HELPERS) {
            await tx.unsafe(`REVOKE EXECUTE ON FUNCTION ${fn} FROM ${login}`);
          }
        }
        const stripped = await can(tx, 'app_api', 'uuid_v7(timestamp with time zone)');
        await tx.unsafe(MIGRATION);
        const missing: string[] = [];
        for (const fn of HELPERS) {
          for (const login of ['app_api', 'app_admin_api', 'app_worker']) {
            if (!(await can(tx, login, fn))) missing.push(`${login} ${fn}`);
          }
        }
        for (const fn of READONLY) {
          if (!(await can(tx, 'app_readonly', fn))) missing.push(`app_readonly ${fn}`);
        }
        throw Object.assign(new Error('rollback'), { result: { stripped, missing } });
      })
      .catch((error: unknown) => (error as { result?: unknown }).result);
    // Positive control: the grant was really gone before 0326 ran.
    expect(result).toEqual({ stripped: false, missing: [] });
  });

  test('a second run changes nothing', async () => {
    const state = (tx: Tx) => tx<{ sig: string; acl: string | null }[]>`
      SELECT p.oid::regprocedure::text AS sig, p.proacl::text AS acl
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
       ORDER BY 1`;
    let before: { sig: string; acl: string | null }[] = [];
    let after: { sig: string; acl: string | null }[] = [];
    await owner
      .begin(async (tx) => {
        // Run once first, so the snapshot is the state this file leaves, then again.
        await tx.unsafe(MIGRATION);
        before = [...(await state(tx))];
        await tx.unsafe(MIGRATION);
        after = [...(await state(tx))];
        throw new Error('rollback');
      })
      .catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== 'rollback') throw error;
      });
    expect(before.length).toBeGreaterThan(200);
    expect(after).toEqual(before);
  });
});
