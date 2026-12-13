import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { BADGE_TRIGGER_SURFACES } from './schema/badge';
import { databaseReady } from './test-env';

// Proves migration 0059_badge_trigger_surfaces_liveness_link.sql (MOD-06-DB-01, P-0408; TRX-102;
// GAP-MOD06-01, GAP-MOD06-03) on the catalogue. The writes are proven in
// schema/badge-models.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0059: badge trigger surfaces and the liveness link', () => {
  test('the trigger-surface CHECK lists exactly the eleven surfaces of the model', async () => {
    const [check] = await owner<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conname = 'badge_applications_trigger_surface_check'`;
    const listed = [...(check?.def ?? '').matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort();
    expect(listed).toEqual([...BADGE_TRIGGER_SURFACES].sort());
  });

  test('liveness_sessions.badge_application_id is a nullable uuid referencing badge_applications, set null on delete', async () => {
    const [column] = await owner<{ type: string; nullable: string }[]>`
      SELECT data_type AS type, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = 'liveness_sessions' AND column_name = 'badge_application_id'`;
    expect(column).toEqual({ type: 'uuid', nullable: 'YES' });
    const [fk] = await owner<{ def: string }[]>`
      SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       WHERE c.conrelid = 'liveness_sessions'::regclass AND c.contype = 'f'
         AND pg_get_constraintdef(c.oid) LIKE '%badge_application_id%'`;
    expect(fk?.def).toBe(
      'FOREIGN KEY (badge_application_id) REFERENCES badge_applications(id) ON DELETE SET NULL',
    );
  });
});
