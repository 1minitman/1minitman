import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0054_has_current_consent.sql (MOD-04-API-02, P-0385; TRX-208): the function
// answers the latest consent of a kind, runs as its owner with pg_temp last in its search_path, and
// only app_api may call it (roles.sql). Its one caller, the discovery count, is proven in
// apps/api/src/modules/member-profile/preferences.integration.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);

afterAll(async () => {
  if (ready) {
    // consent_records is append-only; clean-up only, as in the API's set-up tests.
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM consent_records WHERE user_id IN
                 (SELECT id FROM users WHERE email LIKE ${`consent0054.${run}.%`})`;
    });
    await owner`DELETE FROM users WHERE email LIKE ${`consent0054.${run}.%`}`;
  }
  await owner.end();
});

describe.skipIf(!ready)('migration 0054: has_current_consent()', () => {
  test('runs as its owner, pins pg_temp last, and only app_api may execute it', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE oid = 'has_current_consent(uuid, consent_kind_t)'::regprocedure`;
    expect(fn?.definer).toBe(true);
    expect(fn?.config).toEqual(['search_path=public, pg_temp']);
    const roles = [
      'app_api',
      'app_admin_api',
      'app_worker',
      'app_queue',
      'app_readonly',
      'app_backup',
      'public',
    ];
    const rows = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role,
             has_function_privilege(r, 'has_current_consent(uuid, consent_kind_t)', 'EXECUTE') AS ok
        FROM unnest(${roles}::text[]) AS r`;
    expect(Object.fromEntries(rows.map((row) => [row.role, row.ok]))).toEqual({
      app_api: true,
      app_admin_api: false,
      app_worker: false,
      app_queue: false,
      app_readonly: false,
      app_backup: false,
      public: false,
    });
  });

  test('answers the latest record of the kind: none false, granted true, withdrawn false', async () => {
    const [user] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`consent0054.${run}.1@example.test`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    const id = user!.id;
    const current = async (kind: string) => {
      const [row] = await owner<{ ok: boolean }[]>`
        SELECT has_current_consent(${id}::uuid, ${kind}::consent_kind_t) AS ok`;
      return row!.ok;
    };
    const record = (kind: string, action: string) =>
      owner`INSERT INTO consent_records (user_id, kind, action, version, screen_code)
            VALUES (${id}::uuid, ${kind}::consent_kind_t, ${action}::consent_action_t, 'v1', 'P2')`;
    expect(await current('genotype')).toBe(false);
    await record('genotype', 'granted');
    expect(await current('genotype')).toBe(true);
    expect(await current('faith')).toBe(false);
    await record('genotype', 'withdrawn');
    expect(await current('genotype')).toBe(false);
    await record('genotype', 'granted');
    expect(await current('genotype')).toBe(true);
  });
});
