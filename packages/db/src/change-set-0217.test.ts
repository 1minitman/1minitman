import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0217_report_group_message_freeze.sql (P-0738, TRX-516; GAP-MOD09-35):
// freeze_report_group_messages() is SECURITY DEFINER with a pinned search_path, executable by the
// member API only (never PUBLIC), and refuses a caller who is not the report's own reporter; the
// partial index of group reports exists. Its window and pseudonyms are proven over the member API
// (apps/api safety/report-subjects.integration.test.ts).

const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const api = postgres(urls.api ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
  await api.end();
});

describe.skipIf(!ready)('0217 · the group-message evidence freeze', () => {
  test('a definer with a pinned search_path; EXECUTE for the member API only', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE proname = 'freeze_report_group_messages'`;
    expect(fn!.definer).toBe(true);
    expect(fn!.config).toContain('search_path=public, pg_temp');
    const [grants] = await owner<
      { api: boolean; admin: boolean; worker: boolean; public: boolean }[]
    >`
      SELECT has_function_privilege('app_api', 'freeze_report_group_messages(uuid, uuid)', 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', 'freeze_report_group_messages(uuid, uuid)', 'EXECUTE') AS admin,
             has_function_privilege('app_worker', 'freeze_report_group_messages(uuid, uuid)', 'EXECUTE') AS worker,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      WHERE p.proname = 'freeze_report_group_messages' AND a.grantee = 0) AS public`;
    expect({ ...grants }).toEqual({ api: true, admin: false, worker: false, public: false });
  });

  test("the member API cannot freeze another member's report, or a report that does not exist", async () => {
    const someone = crypto.randomUUID();
    const refused = await api
      .begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${someone}, true)`;
        await tx`SELECT freeze_report_group_messages(${crypto.randomUUID()}, ${crypto.randomUUID()})`;
      })
      .then(
        () => 'ok',
        (error: { code?: string }) => error.code ?? 'error',
      );
    expect(refused).toBe('42501');
    const unknown = await api
      .begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${someone}, true)`;
        await tx`SELECT freeze_report_group_messages(${crypto.randomUUID()}, ${someone})`;
      })
      .then(
        () => 'ok',
        (error: { code?: string }) => error.code ?? 'error',
      );
    expect(unknown).toBe('P0002');
  });

  test("a member who is not the report's reporter cannot freeze it (42501), even as themselves", async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const id of [a, b]) {
      await owner`INSERT INTO users (id, email, first_name)
                  VALUES (${id}, ${`f0217-${id}@example.invalid`}, 'Synthetic')`;
    }
    const [report] = await owner<{ id: string }[]>`
      INSERT INTO reports (reporter_id, subject_type, subject_id, context, reason_key, severity,
                           sla_due_at, include_messages)
      VALUES (${b}, 'group_message', ${crypto.randomUUID()}, 'group_info', 'harass', 5,
              now() + interval '1 hour', true)
      RETURNING id::text AS id`;
    try {
      // A's own context and A as the actor pass the actor guard; the report is B's.
      const code = await api
        .begin(async (tx) => {
          await tx`SELECT set_config('app.user_id', ${a}, true)`;
          await tx`SELECT freeze_report_group_messages(${report!.id}, ${a})`;
        })
        .then(
          () => 'ok',
          (error: { code?: string }) => error.code ?? 'error',
        );
      expect(code).toBe('42501');
    } finally {
      await owner`DELETE FROM reports WHERE id = ${report!.id}`;
      await owner`DELETE FROM users WHERE id IN (${a}, ${b})`;
    }
  });

  test('the reports of one group have their partial index', async () => {
    const [index] = await owner<{ def: string }[]>`
      SELECT pg_get_indexdef('idx_reports_group_subject'::regclass) AS def`;
    expect(index!.def).toContain('(subject_id)');
    expect(index!.def).toContain("subject_type = 'group'");
  });
});
