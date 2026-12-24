import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0260_careers_apply.sql (P-0859, TRX-633): the CV type list and the definer the
// website's job application goes through, the member API's only way into the careers tables. Its
// outcomes are proven through the API (careers.integration.test.ts).

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0260 · careers apply (P-0859)', () => {
  test('web_uploads.mime_types.cv: PDF and Word, server-only', async () => {
    const [row] = await owner<{ value: unknown; is_public: boolean; value_type: string }[]>`
      SELECT value, is_public, value_type FROM remote_config WHERE key = 'web_uploads.mime_types.cv'`;
    expect(row).toEqual({
      value: [
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ],
      is_public: false,
      value_type: 'json',
    });
  });

  test('submit_job_application: a definer with a pinned search_path, for the member API only', async () => {
    const sig = 'submit_job_application(uuid, uuid, jsonb, uuid)';
    const [row] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('app_api', ${sig}, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', ${sig}, 'EXECUTE') AS admin,
             has_function_privilege('app_worker', ${sig}, 'EXECUTE') AS worker,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname = 'submit_job_application' AND x.grantee = 0) AS public,
             (SELECT p.prosecdef FROM pg_proc p WHERE p.proname = 'submit_job_application') AS definer,
             (SELECT p.proconfig::text FROM pg_proc p WHERE p.proname = 'submit_job_application')
               = '{"search_path=public, pg_temp"}' AS pinned`;
    expect({ ...row }).toEqual({
      api: true,
      admin: false,
      worker: false,
      public: false,
      definer: true,
      pinned: true,
    });
  });

  test('malformed input is refused whole (22023)', async () => {
    const code = await owner`
      SELECT * FROM submit_job_application(gen_random_uuid(), gen_random_uuid(),
                                           '{"full_name": 1}'::jsonb, gen_random_uuid())`
      .then(() => 'ok')
      .catch((error: { code?: string }) => error.code);
    expect(code).toBe('22023');
  });
  test('the definer itself: rule 20 compares addresses in lower case, and a CV already attached is refused; nothing written', async () => {
    const run = crypto.randomUUID().slice(0, 8);
    const [job] = await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      return tx<{ id: string }[]>`
        INSERT INTO careers_jobs (slug, title, team, location, employment_type, description_md,
                                  status, published_at, live_revision_id, closes_at, apply_email)
        VALUES (${`c0260-${run}`}, 'Synthetic role', 'Ops', 'Lagos', 'full_time', 'Body',
                'published', now(), gen_random_uuid(), now() + interval '30 days',
                'jobs@example.test')
        RETURNING id::text AS id`;
    });
    const cv = async () => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, scan_status, scanned_at,
                                 upload_url_expires_at)
        VALUES ('cv', ${`web/cv/${crypto.randomUUID()}`}, 'application/pdf', 1024, 'clean', now(),
                now() + interval '10 minutes')
        RETURNING id::text AS id`;
      return row!.id;
    };
    const apply = async (email: string, upload: string) => {
      const [row] = await owner<{ outcome: string }[]>`
        SELECT outcome FROM submit_job_application(gen_random_uuid(), ${job!.id}::uuid,
          ${JSON.stringify({ full_name: 'Ada Obi', email, locale: 'en', consent_future_roles: false })}::text::jsonb,
          ${upload}::uuid)`;
      return row!.outcome;
    };
    const first = await cv();
    const uploads = [first];
    try {
      expect(await apply(`same.${run}@example.test`, first)).toBe('submitted');
      const second = await cv();
      uploads.push(second);
      // The definer lower-cases the address itself: a caller that does not is still caught.
      expect(await apply(`  Same.${run}@Example.TEST `, second)).toBe('duplicate_recent');
      // The first CV is attached to the first application: it cannot be attached to another.
      expect(await apply(`other.${run}@example.test`, first)).toBe('upload_not_clean');
      const [count] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM job_applications WHERE job_id = ${job!.id}::uuid`;
      expect(count!.n).toBe(1);
      const [attached] = await owner<{ id: string | null }[]>`
        SELECT attached_to_id::text AS id FROM web_uploads WHERE id = ${second}::uuid`;
      expect(attached!.id).toBeNull();
    } finally {
      await owner`DELETE FROM job_applications WHERE job_id = ${job!.id}::uuid`;
      await owner`DELETE FROM web_uploads WHERE id = ANY(${uploads}::uuid[])`;
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM careers_jobs WHERE id = ${job!.id}::uuid`;
      });
    }
  });

  test('applications.manage: sensitive, a reason on each use; held by super_admin and admin', async () => {
    const [permission] = await owner<
      { domain: string; sensitive: boolean; reason: boolean; approval: boolean; reauth: boolean }[]
    >`
      SELECT domain, is_sensitive AS sensitive, requires_reason AS reason,
             requires_approval AS approval, requires_reauth AS reauth
        FROM admin_permissions WHERE key = 'applications.manage'`;
    expect(permission).toEqual({
      domain: 'content',
      sensitive: true,
      reason: true,
      approval: false,
      reauth: false,
    });
    const holders = await owner<{ key: string }[]>`
      SELECT r.key FROM admin_role_permissions rp JOIN admin_roles r ON r.id = rp.role_id
       WHERE rp.permission_key = 'applications.manage' AND r.is_system ORDER BY r.key`;
    expect(holders.map((h) => h.key)).toEqual(['admin', 'super_admin']);
  });
});
