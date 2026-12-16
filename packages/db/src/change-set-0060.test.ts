import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0060_face_template_vendor_deletion.sql (MOD-06-API-06, P-0416; TRX-225) on the
// catalogue. The withdrawal that marks the rows is proven in the API's
// verification.integration.test.ts. Also carries the check owed by #405 (P-0408): the predicate of
// migration 0059's `idx_liveness_application`.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const indexDef = async (name: string) => {
  const [row] = await owner<{ def: string }[]>`
    SELECT indexdef AS def FROM pg_indexes WHERE indexname = ${name}`;
  return row?.def ?? '';
};

describe.skipIf(!ready)('migration 0060: face template deletion at the vendor', () => {
  test('face_templates.vendor_deleted_at is a nullable timestamptz', async () => {
    const [column] = await owner<{ type: string; nullable: string }[]>`
      SELECT data_type AS type, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = 'face_templates' AND column_name = 'vendor_deleted_at'`;
    expect(column).toEqual({ type: 'timestamp with time zone', nullable: 'YES' });
  });

  test('the API roles may read vendor_deleted_at, and still not the sealed template reference', async () => {
    const rows = await owner<{ role: string; deleted: boolean; sealed: boolean }[]>`
      SELECT r AS role,
             has_column_privilege(r, 'face_templates', 'vendor_deleted_at', 'SELECT') AS deleted,
             has_column_privilege(r, 'face_templates', 'vendor_template_ref_enc', 'SELECT') AS sealed
        FROM unnest(ARRAY['app_api', 'app_admin_api']) AS r ORDER BY r`;
    // Spread: the RowList carries extra fields toEqual's types do not accept.
    expect([...rows]).toEqual([
      { role: 'app_admin_api', deleted: true, sealed: false },
      { role: 'app_api', deleted: true, sealed: false },
    ]);
  });

  test('the job queue index holds only deleted templates still waiting for the vendor', async () => {
    expect(await indexDef('idx_face_templates_vendor_delete')).toBe(
      'CREATE INDEX idx_face_templates_vendor_delete ON public.face_templates USING btree (deleted_at) WHERE ((deleted_at IS NOT NULL) AND (vendor_deleted_at IS NULL))',
    );
  });

  test('face_template.delete is catalogued every five minutes, destructive and never run on demand', async () => {
    const [job] = await owner<
      { cron: string; module: string; run_now: boolean; destructive: boolean; source: string }[]
    >`
      SELECT cron, module, run_now_allowed AS run_now, is_destructive AS destructive,
             source_ref AS source
        FROM worker_jobs WHERE name = 'face_template.delete'`;
    expect(job).toEqual({
      cron: '*/5 * * * *',
      module: 'A12',
      run_now: false,
      destructive: true,
      source: 'TRX-225',
    });
  });
});

describe.skipIf(!ready)('migration 0059: the liveness link index (owed by #405)', () => {
  test('idx_liveness_application covers only sessions linked to an application', async () => {
    expect(await indexDef('idx_liveness_application')).toBe(
      'CREATE INDEX idx_liveness_application ON public.liveness_sessions USING btree (badge_application_id) WHERE (badge_application_id IS NOT NULL)',
    );
  });
});
