import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves the role separation on a real database (`pnpm services:up && pnpm db:migrate && pnpm db:roles`).
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  queue: process.env.QUEUE_DATABASE_URL,
};
const ready = databaseReady(urls);
const backupReady = databaseReady({ backup: process.env.BACKUP_DATABASE_URL });
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const queue = connect(urls.queue);
afterAll(() => Promise.all([api.end(), worker.end(), queue.end()]));

const denied = (query: Promise<unknown>) =>
  expect(query).rejects.toThrow(/permission denied|must be owner/);

describe.skipIf(!ready)('database roles', () => {
  test('the member API reads data but cannot change the schema', async () => {
    const [row] = await api`SELECT count(*)::int AS n FROM remote_config`;
    expect(row?.n).toBeGreaterThan(0);
    await denied(api`CREATE TABLE should_not_exist (id int)`);
    await denied(api`DROP TABLE remote_config`);
    await denied(api`ALTER TABLE remote_config ADD COLUMN nope int`);
  });

  test('the member API cannot touch admin-only tables or the migration ledger', async () => {
    await denied(api`SELECT 1 FROM vendor_settings`);
    await denied(api`SELECT 1 FROM admin_recovery_codes`);
    await denied(api`SELECT 1 FROM schema_migrations`);
  });

  test('the member API opens privacy requests but never changes or removes one (0184)', async () => {
    await denied(api`UPDATE privacy_requests SET status = 'completed'`);
    await denied(api`DELETE FROM privacy_requests`);
    await denied(
      api`INSERT INTO privacy_requests (user_id, kind, due_at, notes)
          VALUES (gen_random_uuid(), 'erase_sensitive', now(), 'x')`,
    );
  });

  test('the member API never writes account deletions directly, only through the definers (0196)', async () => {
    await denied(
      api`INSERT INTO account_deletions (user_id, reauth_method, scheduled_for)
          VALUES (gen_random_uuid(), 'password', now() + interval '14 days')`,
    );
    await denied(api`UPDATE account_deletions SET status = 'cancelled'`);
    await denied(api`DELETE FROM account_deletions`);
  });

  test('nobody can rewrite the audit log', async () => {
    await denied(api`DELETE FROM admin_audit_log`);
    await denied(worker`UPDATE admin_audit_log SET reason = 'x'`);
  });

  test('the worker cannot run DDL, except creating partitions through the definer function', async () => {
    await denied(worker`CREATE TABLE should_not_exist (id int)`);
    const [row] =
      await worker`SELECT ensure_monthly_partitions('messages', current_date, 1) AS made`;
    expect(row?.made).toBeGreaterThanOrEqual(0);
    await denied(api`SELECT ensure_monthly_partitions('messages', current_date, 1)`);
    // Dropping expired partitions is the worker's alone too (migration 0008, TRX-055).
    await denied(api`SELECT detach_monthly_partition('api_request_samples', '2025-01-01')`);
  });

  test('the queue role owns pgboss and cannot read member data', async () => {
    await queue`CREATE TABLE IF NOT EXISTS pgboss.role_probe (id int)`;
    await queue`DROP TABLE pgboss.role_probe`;
    await denied(queue`SELECT 1 FROM users`);
    await denied(queue`SELECT 1 FROM remote_config`);
  });
});

describe.skipIf(!ready || !backupReady)('the backup login (app_backup)', () => {
  const backup = connect(process.env.BACKUP_DATABASE_URL);
  afterAll(() => backup.end());

  test('reads every table, the migration ledger included, and sees rows behind RLS', async () => {
    const [ledger] = await backup`SELECT count(*)::int AS n FROM schema_migrations`;
    expect(ledger?.n).toBeGreaterThan(0);
    const [row] = await backup`SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    expect(row?.rolbypassrls).toBe(true);
  });

  test('writes nothing and runs no DDL or partition function', async () => {
    await denied(backup`UPDATE remote_config SET key = key WHERE false`);
    await denied(backup`DELETE FROM worker_jobs WHERE false`);
    await denied(backup`CREATE TABLE should_not_exist (id int)`);
    await denied(backup`SELECT detach_monthly_partition('api_request_samples', '2025-01-01')`);
    await denied(backup`SELECT 1 FROM pgboss.job`);
  });
});
