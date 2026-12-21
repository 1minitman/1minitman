import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0222_privacy_evidence.sql (P-0759; TRX-536; GAP-MOD16-58; coordinator rulings
// of 21 Dec 2026): privacy request evidence has its own table, owned by the request; the member
// API login has no access to it and no login deletes a row; a request lists only its own processed
// evidence, while ids it already lists stay after their file is purged; the retention key and the
// processing job are seeded. Rows are this run's own and removed after.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const requests: string[] = [];

afterAll(async () => {
  if (requests.length > 0) {
    await owner`UPDATE privacy_requests SET evidence_media_ids = '{}' WHERE id = ANY (${requests}::uuid[])`;
    await owner`DELETE FROM privacy_evidence WHERE request_id = ANY (${requests}::uuid[])`;
    await owner`DELETE FROM privacy_requests WHERE id = ANY (${requests}::uuid[])`;
  }
  await owner.end();
});

const request = async () => {
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO privacy_requests (kind, due_at, source, contact_email)
    VALUES ('rectify', now() + interval '30 days', 'email', 'p0759@example.test')
    RETURNING id::text AS id`;
  requests.push(row!.id);
  return row!.id;
};

const evidence = async (requestId: string, status = 'active') => {
  const id = crypto.randomUUID();
  await owner`
    INSERT INTO privacy_evidence (id, request_id, storage_key, mime_type, bytes, sha256, status)
    VALUES (${id}::uuid, ${requestId}::uuid, ${`privacy/${requestId}/${id}`}, 'image/jpeg', 1000,
            ${'a'.repeat(64)}, ${status})`;
  return id;
};

const list = (requestId: string, ids: string[]) => owner`
  UPDATE privacy_requests SET evidence_media_ids = ${`{${ids.join(',')}}`}::uuid[]
   WHERE id = ${requestId}::uuid`;

const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return null;
  } catch (error) {
    return (error as { message: string }).message;
  }
};

describe.skipIf(!ready)('0222 · privacy request evidence', () => {
  test('row security on; the member API login has no privilege; no login may delete a row', async () => {
    const [table] = await owner<{ rls: boolean }[]>`
      SELECT relrowsecurity AS rls FROM pg_class WHERE oid = 'privacy_evidence'::regclass`;
    expect(table!.rls).toBe(true);
    const rights = await owner<
      { role: string; select: boolean; insert: boolean; delete: boolean }[]
    >`
      SELECT r AS role,
             has_table_privilege(r, 'privacy_evidence', 'SELECT') AS select,
             has_table_privilege(r, 'privacy_evidence', 'INSERT') AS insert,
             has_table_privilege(r, 'privacy_evidence', 'DELETE') AS delete
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS r
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
       ORDER BY r`;
    expect([...rights]).toEqual([
      { role: 'app_admin_api', select: true, insert: true, delete: false },
      { role: 'app_api', select: false, insert: false, delete: false },
      { role: 'app_worker', select: true, insert: true, delete: false },
    ]);
  });

  test('the key is privacy/<request>/<id>; a deleted row has deleted_at and may drop its hash', async () => {
    const r = await request();
    const id = crypto.randomUUID();
    expect(
      await refusal(
        () => owner`
          INSERT INTO privacy_evidence (id, request_id, storage_key, mime_type, bytes, sha256)
          VALUES (${id}::uuid, ${r}::uuid, ${`u/${r}/${id}`}, 'image/jpeg', 1, ${'b'.repeat(64)})`,
      ),
    ).toContain('ck_privacy_evidence_key');
    const live = await evidence(r);
    expect(
      await refusal(
        () => owner`UPDATE privacy_evidence SET sha256 = NULL WHERE id = ${live}::uuid`,
      ),
    ).toContain('ck_privacy_evidence_hash');
    await owner`
      UPDATE privacy_evidence SET status = 'deleted', deleted_at = now(), sha256 = NULL
       WHERE id = ${live}::uuid`;
    expect(
      await refusal(
        () => owner`UPDATE privacy_evidence SET deleted_at = NULL WHERE id = ${live}::uuid`,
      ),
    ).toContain('ck_privacy_evidence_deleted');
  });

  test('a request lists only its own processed evidence, each once', async () => {
    const r = await request();
    const other = await request();
    const mine = await evidence(r);
    const theirs = await evidence(other);
    const pending = await evidence(r, 'processing');
    expect(await refusal(() => list(r, [theirs]))).toContain('only this request');
    expect(await refusal(() => list(r, [pending]))).toContain('only this request');
    expect(await refusal(() => list(r, [crypto.randomUUID()]))).toContain('only this request');
    expect(await refusal(() => list(r, [mine, mine]))).toContain('listed twice');
    await list(r, [mine]);
    const [row] = await owner<{ ids: string[] }[]>`
      SELECT evidence_media_ids::text[] AS ids FROM privacy_requests WHERE id = ${r}::uuid`;
    expect(row!.ids).toEqual([mine]);
  });

  test('an id already listed stays when its file is purged; a new one is still checked', async () => {
    const r = await request();
    const first = await evidence(r);
    const second = await evidence(r);
    await list(r, [first]);
    await owner`
      UPDATE privacy_evidence SET status = 'deleted', deleted_at = now(), sha256 = NULL
       WHERE id = ${first}::uuid`;
    await list(r, [first, second]);
    // Another change to the request leaves the list alone and is not refused either.
    await owner`UPDATE privacy_requests SET notes = 'checked' WHERE id = ${r}::uuid`;
    const third = await evidence(r, 'processing');
    expect(await refusal(() => list(r, [first, second, third]))).toContain('only this request');
  });

  test('privacy.evidence_retention_days: 90, an int bounded 1..3650, in days, privacy, not public', async () => {
    const [key] = await owner<
      {
        value: unknown;
        type: string;
        public: boolean;
        min: string;
        max: string;
        unit: string;
        group: string;
      }[]
    >`
      SELECT value, value_type AS type, is_public AS public, min_value::text AS min,
             max_value::text AS max, unit, group_key AS group
        FROM remote_config WHERE key = 'privacy.evidence_retention_days'`;
    expect(key).toEqual({
      value: 90,
      type: 'int',
      public: false,
      min: '1',
      max: '3650',
      unit: 'days',
      group: 'privacy',
    });
  });

  test('privacy_evidence.process is seeded, run on upload complete, not destructive', async () => {
    const [job] = await owner<{ schedule: string; destructive: boolean; active: boolean }[]>`
      SELECT schedule, is_destructive AS destructive, is_active AS active
        FROM worker_jobs WHERE name = 'privacy_evidence.process'`;
    expect(job).toEqual({ schedule: 'on upload complete', destructive: false, active: true });
  });
});
