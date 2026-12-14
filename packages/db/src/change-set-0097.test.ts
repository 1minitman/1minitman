import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0097_safety_evidence_and_age_check.sql and its grants in roles/roles.sql
// (MOD-09-DB-01, P-0479, TRX-273) on a real database, as the login each rule is about: the member
// API (app_api, with a member context), the admin API (app_admin_api) and the worker
// (app_worker). Every attempt runs in a transaction that is rolled back. The parents (two members,
// a report and an appeal each, an upload each) are written once by the migration role and removed
// after.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const api = postgres(urls.api ?? '', { max: 1, onnotice: () => {} });
const admin = postgres(urls.admin ?? '', { max: 1, onnotice: () => {} });
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
/**
 * The keys 0097 seeds or moves into group `safety`. Other migrations may put more keys in the
 * group (`safety.sanction_durations` already is), so the check is scoped to these.
 */
const SAFETY_GROUP_KEYS = [
  'appeals.sla_hours',
  'appeals.window_days',
  'block.rematch_hours',
  'block.undo_seconds',
  'cases.claim_timeout_minutes',
  'evidence.viewer_idle_minutes',
  'reports.evidence_message_count',
  'safety.sanctions_ladder',
] as const;

class Rollback extends Error {}

/**
 * Runs `body` on `sql` as the member `as` (or with no member context) and rolls back. Answers 'ok',
 * or the SQLSTATE of the refusal.
 */
const attempt = async (
  sql: postgres.Sql,
  as: string | null,
  body: (tx: postgres.TransactionSql) => Promise<unknown>,
): Promise<string> => {
  try {
    await sql.begin(async (tx) => {
      if (as) await tx`SELECT set_config('app.user_id', ${as}, true)`;
      await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (error instanceof Rollback) return 'ok';
    return (error as { code?: string }).code ?? 'error';
  }
  return 'ok';
};

interface Member {
  id: string;
  report: string;
  appeal: string;
  upload: string;
}
const members: Member[] = [];
const reportIds: string[] = [];

describe.skipIf(!ready)('migration 0097: evidence, age check and safety keys', () => {
  beforeAll(async () => {
    const ids = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`ev.${run}.1@example.test`}, 'Synthetic', 'Member', 'active', 10),
             (${`ev.${run}.2@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`;
    const [a, b] = ids.map((r) => r.id) as [string, string];
    for (const [id, against] of [
      [a, b],
      [b, a],
    ] as const) {
      const [report] = await owner<{ id: string }[]>`
        INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                             severity, sla_due_at)
        VALUES (${id}::uuid, ${against}::uuid, 'user', 'chat_actions', 'harass', 3,
                now() + interval '1 hour')
        RETURNING id::text AS id`;
      const [restriction] = await owner<{ id: string }[]>`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code)
        VALUES (${id}::uuid, 'restricted', 'moderator', 'harass') RETURNING id::text AS id`;
      const [appeal] = await owner<{ id: string }[]>`
        INSERT INTO appeals (user_id, restriction_id, text)
        VALUES (${id}::uuid, ${restriction!.id}::uuid, 'My side') RETURNING id::text AS id`;
      const [upload] = await owner<{ id: string }[]>`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes)
        VALUES (${id}::uuid, 'evidence', ${`test/ev/${run}/${id}`}, 'image/jpeg', 1024)
        RETURNING id::text AS id`;
      members.push({ id, report: report!.id, appeal: appeal!.id, upload: upload!.id });
      reportIds.push(report!.id);
    }
  });
  afterAll(async () => {
    // Reports outlive their members (ON DELETE SET NULL), so they go first; their evidence goes
    // with them (cascade). Appeals, restrictions and uploads go with the members.
    if (reportIds.length) await owner`DELETE FROM reports WHERE id IN ${owner(reportIds)}`;
    await owner`DELETE FROM users WHERE email LIKE ${`ev.${run}.%`}`;
    await Promise.all([owner.end(), api.end(), admin.end(), worker.end()]);
  });

  const me = () => members[0]!;
  const other = () => members[1]!;

  const addReportEvidence = (report: string) => (tx: postgres.TransactionSql) =>
    tx`INSERT INTO report_evidence (id, report_id, kind, snapshot)
       VALUES (uuid_v7(), ${report}::uuid, 'profile_snapshot', '{"nickname":"Ife"}'::jsonb)`;
  const addReportMedia =
    (report: string, kind: 'screenshot' | 'media', media: string) =>
    (tx: postgres.TransactionSql) =>
      tx`INSERT INTO report_evidence (id, report_id, kind, media_id)
         VALUES (uuid_v7(), ${report}::uuid, ${kind}, ${media}::uuid)`;
  const addAppealEvidence = (appeal: string, upload: string) => (tx: postgres.TransactionSql) =>
    tx`INSERT INTO appeal_evidence (id, appeal_id, media_id, caption)
       VALUES (uuid_v7(), ${appeal}::uuid, ${upload}::uuid, 'A screenshot')`;

  test('GAP-MOD09-01: an age check carries the document sent and when', async () => {
    const columns = await owner<{ name: string; type: string; nullable: string }[]>`
      SELECT column_name AS name, data_type AS type, is_nullable AS nullable
        FROM information_schema.columns
       WHERE table_name = 'age_verification_requests' AND column_name IN ('media_id', 'submitted_at')
       ORDER BY column_name`;
    expect([...columns]).toEqual([
      { name: 'media_id', type: 'uuid', nullable: 'YES' },
      { name: 'submitted_at', type: 'timestamp with time zone', nullable: 'YES' },
    ]);
    const [fk] = await owner<{ definition: string }[]>`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = 'age_verification_requests'::regclass AND contype = 'f'
         AND conname = 'age_verification_requests_media_id_fkey'`;
    expect(fk?.definition).toBe(
      'FOREIGN KEY (media_id) REFERENCES media_assets(id) ON DELETE SET NULL',
    );
  });

  test('GAP-MOD09-08: the two sourced keys are seeded; the unsourced ones hold no value', async () => {
    const rows = await owner<
      { key: string; value: unknown; unit: string; group: string; public: boolean }[]
    >`
      SELECT key, value, unit, group_key AS group, is_public AS public FROM remote_config
       WHERE key IN ('evidence.viewer_idle_minutes', 'reports.evidence_message_count',
                     'reports.screenshots_max', 'appeals.evidence_max')
         -- An unsourced key may exist not set (0111 seeds appeals.evidence_max as JSON null,
         -- GAP-MOD04-27); what must not exist is an invented value.
         AND value <> 'null'::jsonb
       ORDER BY key`;
    expect([...rows]).toEqual([
      {
        key: 'evidence.viewer_idle_minutes',
        value: 10,
        unit: 'minutes',
        group: 'safety',
        public: false,
      },
      {
        key: 'reports.evidence_message_count',
        value: 50,
        unit: 'messages',
        group: 'safety',
        public: false,
      },
    ]);
    const grouped = await owner<{ key: string; unit: string | null }[]>`
      SELECT key, unit FROM remote_config
       WHERE group_key = 'safety' AND key = ANY(${[...SAFETY_GROUP_KEYS]}::text[])
       ORDER BY key`;
    expect([...grouped]).toEqual([
      { key: 'appeals.sla_hours', unit: 'hours' },
      { key: 'appeals.window_days', unit: 'days' },
      { key: 'block.rematch_hours', unit: 'hours' },
      { key: 'block.undo_seconds', unit: 'seconds' },
      { key: 'cases.claim_timeout_minutes', unit: 'minutes' },
      { key: 'evidence.viewer_idle_minutes', unit: 'minutes' },
      { key: 'reports.evidence_message_count', unit: 'messages' },
      { key: 'safety.sanctions_ladder', unit: null },
    ]);
  });

  test('member API: adds evidence to its own report, never to another member’s', async () => {
    expect(await attempt(api, me().id, addReportEvidence(me().report))).toBe('ok');
    // Another member's report: the row-level check refuses it.
    expect(await attempt(api, me().id, addReportEvidence(other().report))).toBe('42501');
    // With no member context, nothing passes the check.
    expect(await attempt(api, null, addReportEvidence(me().report))).toBe('42501');
    // A screenshot is the reporter's own upload; another member's media is refused as one, but
    // may be frozen as kind 'media' (the reported member's photo).
    expect(
      await attempt(api, me().id, addReportMedia(me().report, 'screenshot', me().upload)),
    ).toBe('ok');
    expect(
      await attempt(api, me().id, addReportMedia(me().report, 'screenshot', other().upload)),
    ).toBe('42501');
    expect(await attempt(api, me().id, addReportMedia(me().report, 'media', other().upload))).toBe(
      'ok',
    );
  });

  test('member API: adds a screenshot of its own to its own appeal, nothing else', async () => {
    expect(await attempt(api, me().id, addAppealEvidence(me().appeal, me().upload))).toBe('ok');
    // Another member's appeal, or another member's upload on its own appeal.
    expect(await attempt(api, me().id, addAppealEvidence(other().appeal, me().upload))).toBe(
      '42501',
    );
    expect(await attempt(api, me().id, addAppealEvidence(me().appeal, other().upload))).toBe(
      '42501',
    );
  });

  test('member API: reads, changes and deletes no evidence, its own included', async () => {
    for (const table of ['report_evidence', 'appeal_evidence']) {
      expect(await attempt(api, me().id, (tx) => tx`SELECT 1 FROM ${tx(table)} LIMIT 1`)).toBe(
        '42501',
      );
      expect(
        await attempt(api, me().id, (tx) => tx`UPDATE ${tx(table)} SET created_at = now()`),
      ).toBe('42501');
      expect(await attempt(api, me().id, (tx) => tx`DELETE FROM ${tx(table)}`)).toBe('42501');
    }
    // So an insert cannot hand the row back.
    expect(
      await attempt(
        api,
        me().id,
        (tx) => tx`INSERT INTO report_evidence (report_id, kind, snapshot)
                   VALUES (${me().report}::uuid, 'call_metadata', '{"seconds":40}'::jsonb)
                   RETURNING id`,
      ),
    ).toBe('42501');
  });

  test('admin API: reads evidence, never adds, changes or deletes it', async () => {
    for (const table of ['report_evidence', 'appeal_evidence']) {
      expect(await attempt(admin, null, (tx) => tx`SELECT 1 FROM ${tx(table)} LIMIT 1`)).toBe('ok');
      expect(
        await attempt(admin, null, (tx) => tx`UPDATE ${tx(table)} SET created_at = now()`),
      ).toBe('42501');
      expect(await attempt(admin, null, (tx) => tx`DELETE FROM ${tx(table)}`)).toBe('42501');
    }
    expect(await attempt(admin, null, addReportEvidence(me().report))).toBe('42501');
    expect(await attempt(admin, null, addAppealEvidence(me().appeal, me().upload))).toBe('42501');
  });

  test('worker: reads and deletes evidence (the purge), never adds or changes it', async () => {
    for (const table of ['report_evidence', 'appeal_evidence']) {
      expect(await attempt(worker, null, (tx) => tx`SELECT 1 FROM ${tx(table)} LIMIT 1`)).toBe(
        'ok',
      );
      expect(await attempt(worker, null, (tx) => tx`DELETE FROM ${tx(table)} WHERE false`)).toBe(
        'ok',
      );
      expect(
        await attempt(worker, null, (tx) => tx`UPDATE ${tx(table)} SET created_at = now()`),
      ).toBe('42501');
    }
    expect(await attempt(worker, null, addReportEvidence(me().report))).toBe('42501');
  });

  test('a stored row is never changed, by any role; it goes with its report', async () => {
    // The migration role owns the tables, so only the trigger stands in its way.
    const outcome = await attempt(owner, null, async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO report_evidence (report_id, kind, snapshot)
        VALUES (${me().report}::uuid, 'profile_snapshot', '{"nickname":"Ife"}'::jsonb)
        RETURNING id::text AS id`;
      const [shot] = await tx<{ id: string }[]>`
        INSERT INTO appeal_evidence (appeal_id, media_id) VALUES (${me().appeal}::uuid, ${me().upload}::uuid)
        RETURNING id::text AS id`;
      const refused: string[] = [];
      for (const [table, id] of [
        ['report_evidence', row!.id],
        ['appeal_evidence', shot!.id],
      ] as const) {
        try {
          await tx.savepoint(
            (sp) => sp`UPDATE ${sp(table)} SET created_at = now() WHERE id = ${id}::uuid`,
          );
        } catch (error) {
          refused.push(`${table} ${(error as { code?: string }).code}`);
        }
      }
      expect(refused).toEqual(['report_evidence 42501', 'appeal_evidence 42501']);
      // DELETE stays open for the cascade from the report.
      await tx`DELETE FROM reports WHERE id = ${me().report}::uuid`;
      const [left] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM report_evidence WHERE id = ${row!.id}::uuid`;
      expect(left!.n).toBe(0);
    });
    expect(outcome).toBe('ok');
  });

  test('the member policies are INSERT only, and both tables have row-level security on', async () => {
    const policies = await owner<{ table: string; name: string; cmd: string }[]>`
      SELECT tablename AS table, policyname AS name, cmd FROM pg_policies
       WHERE tablename IN ('report_evidence', 'appeal_evidence') ORDER BY tablename, policyname`;
    expect([...policies]).toEqual([
      { table: 'appeal_evidence', name: 'appeal_evidence_member_add', cmd: 'INSERT' },
      { table: 'report_evidence', name: 'report_evidence_member_add', cmd: 'INSERT' },
    ]);
    const rls = await owner<{ table: string; on: boolean }[]>`
      SELECT relname AS table, relrowsecurity AS on FROM pg_class
       WHERE relname IN ('report_evidence', 'appeal_evidence') ORDER BY relname`;
    expect([...rls]).toEqual([
      { table: 'appeal_evidence', on: true },
      { table: 'report_evidence', on: true },
    ]);
  });
});
