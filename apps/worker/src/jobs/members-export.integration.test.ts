import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import type { ExportStorage } from '../exports/settings';
import { MEMBERS_EXPORT_COLUMNS } from '../exports/members-file';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createExportsAdminBuild } from './exports-admin-build';

// MOD-01's exports.admin.build, its member plan (MOD-05-API-02, P-0396; TRX-211, GAP-MOD05-08),
// on PostgreSQL and the local S3 double. Rows are this file's own, and the build claims among
// this file's exports only (`onlyIds`, P-1460), whatever other suites left queued.

const OLDEST = new Date('1999-06-01T00:00:00Z');
const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('exports.admin.build: member exports', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const s3 = startLocalS3();
  const storage = (): ExportStorage => ({
    ok: true,
    target: {
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket: 'exports',
    },
  });
  const run = crypto.randomUUID().slice(0, 8);
  let adminId = '';
  const members: { id: string; email: string; phone: string; first: string; last: string }[] = [];

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await owner`DELETE FROM admin_exports WHERE created_at = ${OLDEST}`;
    const [admin] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name)
      VALUES (${`members-export.${run}@example.test`}, 'Export Test', 'Export Test') RETURNING id`;
    adminId = admin!.id;
    for (const [i, nickname] of ['Chioma', '=cmd|calc'].entries()) {
      const email = `export.${i}.${run}@example.test`;
      const phone = `+23480312${String(Math.floor(Math.random() * 100_000)).padStart(5, '0')}`;
      const first = `Synthia${i}`;
      const last = `Exporter${i}`;
      const [user] = await owner<{ id: string }[]>`
        INSERT INTO users (email, first_name, last_name, status, plan, onboarding_step, country)
        VALUES (${email}, ${first}, ${last}, 'active', 'gold', 10, 'NG') RETURNING id::text AS id`;
      await owner`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id)
        VALUES (${user!.id}::uuid, ${nickname}, DATE '1993-07-04', 'woman', 'men', 'long_term', 1)`;
      await owner`
        INSERT INTO phone_numbers (user_id, e164, country, verified_at)
        VALUES (${user!.id}::uuid, ${phone}, 'NG', now())`;
      members.push({ id: user!.id, email, phone, first, last });
    }
  });
  afterAll(async () => {
    await owner`DELETE FROM admin_exports WHERE requested_by = ${adminId}`;
    await owner`DELETE FROM users WHERE id = ANY(${members.map((m) => m.id)}::uuid[])`;
    await owner`DELETE FROM admin_users WHERE id = ${adminId}`;
    await owner.end();
    await worker.close();
    await s3.stop();
  });

  /** This file's exports: the job claims among them only (P-1460). */
  const exportIds: string[] = [];
  const queue = async (filters: Record<string, unknown>, format = 'csv') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_exports (requested_by, permission_key, module, kind, format, filters, created_at)
      VALUES (${adminId}, 'users.export', 'A09', 'members', ${format},
              ${owner.json(filters as postgres.JSONValue)}, ${OLDEST})
      RETURNING id`;
    exportIds.push(row!.id);
    return row!.id;
  };
  const exportRow = async (id: string) => {
    const [row] = await owner<
      {
        status: string;
        row_count: string | null;
        storage_key: string | null;
        error: string | null;
      }[]
    >`
      SELECT status, row_count::text, storage_key, error FROM admin_exports WHERE id = ${id}`;
    return row!;
  };
  const build = () =>
    createExportsAdminBuild({ storage, onlyIds: [...exportIds] }).handle(
      {},
      { database: worker, logger: recordingLogger() },
    );

  test('a member export is built as CSV with the directory columns only, never contact details or names', async () => {
    const id = await queue({ member_ids: members.map((m) => m.id) });
    await build();
    const row = await exportRow(id);
    expect(row).toMatchObject({
      status: 'ready',
      row_count: '2',
      storage_key: `members/${id}.csv`,
    });
    const file = new TextDecoder().decode(s3.objects.get(`exports/members/${id}.csv`)!.body);
    const lines = file.split('\r\n').filter(Boolean);
    expect(lines[0]).toBe(MEMBERS_EXPORT_COLUMNS.join(','));
    expect(lines).toHaveLength(3);
    for (const member of members) {
      expect(file).toContain(member.id.slice(-8));
      for (const secret of [member.email, member.phone, member.first, member.last, '1993-07-04']) {
        expect(file).not.toContain(secret);
      }
    }
    expect(file).toContain(`'=cmd|calc`);
  });

  test('a member export with bad ids or another format fails without a file', async () => {
    const bad = await queue({ member_ids: ['not-a-uuid'] });
    await build();
    expect(await exportRow(bad)).toMatchObject({
      status: 'failed',
      error: 'invalid_request:filters',
    });
    const jsonl = await queue({ member_ids: [members[0]!.id] }, 'jsonl');
    await build();
    expect(await exportRow(jsonl)).toMatchObject({
      status: 'failed',
      error: 'invalid_request:format',
    });
  });
});
