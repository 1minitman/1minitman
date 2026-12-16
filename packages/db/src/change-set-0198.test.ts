import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migrations 0198_contact_route_job.sql and 0199_support_author_visitor.sql (the enum value
// in its own file, as the migrations README requires) (MOD-14-API-followup-submission-routing, P-0640;
// TRX-424): the `visitor` author kind and `ck_support_messages_visitor`, and the
// `contact.route_submissions` catalogue row, every minute, runnable from the Jobs page, not
// destructive, on A29.
const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(() => owner.end());

describe.skipIf(!ready)('migration 0198: the contact routing job', () => {
  test('author_kind_t has visitor, after the existing values', async () => {
    const rows = await owner<{ label: string }[]>`
      SELECT enumlabel AS label FROM pg_enum
       WHERE enumtypid = 'author_kind_t'::regtype ORDER BY enumsortorder`;
    expect(rows.map((row) => row.label)).toEqual(['member', 'agent', 'system', 'visitor']);
  });

  test('ck_support_messages_visitor: a visitor message names no member and no admin', async () => {
    const [row] = await owner<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conname = 'ck_support_messages_visitor' AND conrelid = 'support_messages'::regclass`;
    expect(row?.def).toContain('author_user_id IS NULL');
    expect(row?.def).toContain('author_admin_id IS NULL');
  });

  test('contact.route_submissions: every minute, runnable now, not destructive, active, A29', async () => {
    const rows = await owner`
      SELECT schedule, cron, module, run_now_allowed, is_destructive, is_active, source_ref
        FROM worker_jobs WHERE name = 'contact.route_submissions'`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      {
        schedule: 'every minute',
        cron: '* * * * *',
        module: 'A29',
        run_now_allowed: true,
        is_destructive: false,
        is_active: true,
        source_ref: 'TRX-424; TRX-064; P-0640',
      },
    ]);
  });

  test('run a second time, 0198 keeps a cron and a row staff edited, and sets a missing cron', async () => {
    const file = readFileSync(
      new URL('../migrations/0198_contact_route_job.sql', import.meta.url),
      'utf8',
    );
    const read = async (tx: postgres.TransactionSql) =>
      (
        await tx<{ cron: string | null; is_active: boolean }[]>`
          SELECT cron, is_active FROM worker_jobs WHERE name = 'contact.route_submissions'`
      ).map((row) => ({ ...row }));
    const rolledBack = new Error('rolled back');
    const seen: unknown[] = [];
    await owner
      .begin(async (tx) => {
        await tx`
          UPDATE worker_jobs SET cron = '*/5 * * * *', is_active = false
           WHERE name = 'contact.route_submissions'`;
        await tx.unsafe(file);
        seen.push(await read(tx));
        await tx`UPDATE worker_jobs SET cron = NULL WHERE name = 'contact.route_submissions'`;
        await tx.unsafe(file);
        seen.push(await read(tx));
        throw rolledBack;
      })
      .catch((error: unknown) => {
        if (error !== rolledBack) throw error;
      });
    expect(seen).toEqual([
      [{ cron: '*/5 * * * *', is_active: false }],
      [{ cron: '* * * * *', is_active: false }],
    ]);
  });
});
