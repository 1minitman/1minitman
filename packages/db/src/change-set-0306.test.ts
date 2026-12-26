import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0306_audit_chain_runs_admin_read_only.sql (P-1042, TRX-818; survey P-1040,
// ruling 12): the admin API reads the audit chain's run log and writes only `incident_id` (an
// incident's link, MOD-17 rule 14); the worker, which runs audit.verify_chain (an admin-started run
// included), still writes it.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

describe.skipIf(!ready)(
  'migration 0306: admin_audit_chain_runs is read-only for the admin API',
  () => {
    test('app_admin_api reads and stamps incident_id only; app_worker inserts and updates', async () => {
      const [row] = await owner<Record<string, boolean>[]>`
      SELECT has_table_privilege('app_admin_api', 'admin_audit_chain_runs', 'SELECT') AS admin_select,
             has_table_privilege('app_admin_api', 'admin_audit_chain_runs', 'INSERT') AS admin_insert,
             has_table_privilege('app_admin_api', 'admin_audit_chain_runs', 'UPDATE') AS admin_update,
             has_table_privilege('app_admin_api', 'admin_audit_chain_runs', 'DELETE') AS admin_delete,
             has_column_privilege('app_admin_api', 'admin_audit_chain_runs', 'incident_id', 'UPDATE')
               AS admin_update_incident,
             has_column_privilege('app_admin_api', 'admin_audit_chain_runs', 'result', 'UPDATE')
               AS admin_update_result,
             has_table_privilege('app_worker', 'admin_audit_chain_runs', 'INSERT') AS worker_insert,
             has_table_privilege('app_worker', 'admin_audit_chain_runs', 'UPDATE') AS worker_update`;
      expect({ ...row }).toEqual({
        admin_select: true,
        admin_insert: false,
        admin_update: false,
        admin_delete: false,
        admin_update_incident: true,
        admin_update_result: false,
        worker_insert: true,
        worker_update: true,
      });
    });
  },
);
