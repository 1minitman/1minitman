import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0029_email_suppressions_id.sql (MOD-11-API-06, GAP-MOD11-26) on a real
// database: every suppression has its own `id` for the admin list's keyset, the address stays
// the primary key, and the change applies to a table that already holds rows. Every row written
// here is synthetic and removed again.
const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });
const run = randomUUID().slice(0, 8);
const address = (n: number) => `sc0029-${run}-${n}@example.test`;

afterAll(async () => {
  if (ready) await worker`DELETE FROM email_suppressions WHERE email LIKE ${`sc0029-${run}-%`}`;
  await worker.end();
});

describe.skipIf(!ready)('migration 0029: email_suppressions.id', () => {
  test('id is a uuid, not null, unique, with a default; email stays the key', async () => {
    const [column] = await worker<{ type: string; nullable: string; fallback: string }[]>`
      SELECT data_type AS type, is_nullable AS nullable, column_default AS fallback
        FROM information_schema.columns
       WHERE table_name = 'email_suppressions' AND column_name = 'id'`;
    expect(column).toEqual({ type: 'uuid', nullable: 'NO', fallback: 'uuid_v7()' });
    const constraints = await worker<{ name: string; kind: string; def: string }[]>`
      SELECT conname AS name, contype AS kind, pg_get_constraintdef(oid) AS def
        FROM pg_constraint
       WHERE conrelid = 'email_suppressions'::regclass AND contype IN ('p', 'u')
       ORDER BY conname`;
    expect([...constraints]).toEqual([
      { name: 'email_suppressions_pkey', kind: 'p', def: 'PRIMARY KEY (email)' },
      { name: 'uq_email_suppressions_id', kind: 'u', def: 'UNIQUE (id)' },
    ]);
    const [index] = await worker<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'idx_email_suppressions_created'`;
    expect(index?.def).toContain('(created_at DESC, id DESC)');
  });

  test('an insert that names no id, as the worker makes through record_email_suppression() (0362), gets its own', async () => {
    await worker`SELECT record_email_suppression(${address(1)}::citext, 'hard_bounce'::text)`;
    await worker`SELECT record_email_suppression(${address(2)}::citext, 'complaint'::text)`;
    const rows = await worker<{ id: string }[]>`
      SELECT id FROM email_suppressions WHERE email LIKE ${`sc0029-${run}-%`}`;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  });

  test('the change applies to a table holding rows: each row gets a distinct id', async () => {
    const file = readFileSync(
      new URL('../migrations/0029_email_suppressions_id.sql', import.meta.url),
      'utf8',
    );
    // The file's statements, run on a copy of the table as it was before 0029.
    const statements = file
      .split('\n')
      .filter((line) => !line.startsWith('--'))
      .join('\n')
      .replaceAll('email_suppressions', 'es0029')
      .split(';')
      .map((statement) => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(3);
    const ids = await worker
      .begin(async (tx) => {
        await tx`CREATE TEMP TABLE es0029 (
                   email citext PRIMARY KEY, reason text NOT NULL,
                   created_at timestamptz NOT NULL DEFAULT now())`;
        await tx`INSERT INTO es0029 (email, reason)
                 SELECT 'sc0029-old-' || n || '@example.test', 'hard_bounce'
                   FROM generate_series(1, 50) AS n`;
        for (const statement of statements) await tx.unsafe(statement);
        const rows = await tx<{ id: string | null }[]>`SELECT id FROM es0029`;
        throw Object.assign(new Error('rollback'), { rows });
      })
      .catch((error: { rows?: { id: string | null }[] }) => {
        if (!error.rows) throw error;
        return error.rows.map((row) => row.id);
      });
    expect(ids).toHaveLength(50);
    expect(ids.every((id) => typeof id === 'string')).toBe(true);
    expect(new Set(ids).size).toBe(50);
  });
});
