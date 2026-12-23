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
});
