import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0311_evidence_prefix_and_upload_grants.sql (P-1055, TRX-831; P-1052 M11 and a
// low): a member's evidence upload is keyed `e/<user>/<media>` and every other kind keeps
// `u/<user>/<media>`, as the member API (app_api) inserts them; and app_api may UPDATE only the
// attach columns of web_uploads, never its scan status. Member statements are rolled back; the
// synthetic member is removed afterwards.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);

type Tx = postgres.TransactionSql;
class Rollback extends Error {}

let member = '';

beforeAll(async () => {
  if (!ready) return;
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status)
    VALUES (${`p1055-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active') RETURNING id`;
  member = row!.id;
});

afterAll(async () => {
  if (ready && member) await worker`DELETE FROM users WHERE id = ${member}::uuid`;
  await Promise.all([api.end(), worker.end()]);
});

/** One statement as the member, in a savepoint: 'ok' or the SQLSTATE it failed with. */
const asMember = async (run: (tx: Tx) => PromiseLike<unknown>): Promise<string> => {
  let outcome = 'ok';
  await api
    .begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${member}, true)`;
      try {
        await tx.savepoint(async (inner) => {
          await run(inner);
        });
      } catch (error) {
        outcome = (error as { code?: string }).code ?? String(error);
      }
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return outcome;
};

const upload = (kind: string, prefix: 'e' | 'u') => {
  const id = randomUUID();
  return (tx: Tx) => tx`
    INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes)
    VALUES (${id}, ${member}, ${kind}::media_kind_t, ${`${prefix}/${member}/${id}`}, 'image/jpeg', 10)`;
};

describe.skipIf(!ready)('0311 · evidence prefix and web_uploads grants (P-1055)', () => {
  test('evidence goes under e/<user>/<media> only; every other kind stays under u/', async () => {
    expect({
      evidence: await asMember(upload('evidence', 'e')),
      evidenceOldKey: await asMember(upload('evidence', 'u')),
      photo: await asMember(upload('photo', 'u')),
      photoUnderEvidence: await asMember(upload('photo', 'e')),
    }).toEqual({
      evidence: 'ok',
      evidenceOldKey: '42501',
      photo: 'ok',
      photoUnderEvidence: '42501',
    });
  });

  test('app_api may update the attach columns of web_uploads, never the scan status', async () => {
    const [row] = await worker<{ id: string }[]>`
      INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, upload_url_expires_at)
      VALUES ('contact_attachment', ${`web/p1055/${randomUUID()}`}, 'image/png', 10,
              now() + interval '10 minutes')
      RETURNING id::text AS id`;
    try {
      const attach = await asMember(
        (tx) => tx`UPDATE web_uploads SET attached_to_type = 'contact_submissions',
                     attached_to_id = ${randomUUID()}::uuid WHERE id = ${row!.id}::uuid`,
      );
      const clean = await asMember(
        (tx) => tx`UPDATE web_uploads SET scan_status = 'clean' WHERE id = ${row!.id}::uuid`,
      );
      expect({ attach, clean }).toEqual({ attach: 'ok', clean: '42501' });
    } finally {
      await worker`DELETE FROM web_uploads WHERE id = ${row!.id}::uuid`;
    }
  });
});
