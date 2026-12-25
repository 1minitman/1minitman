import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0291_investor_document_grants.sql (P-0871, TRX-646): the grant's new columns
// and checks, the link's lifetime key, W09 and its placeholder copy, and `open_investor_grant`,
// the member API's only way to open a granted document: unknown, revoked, expired and no longer
// grantable links refused, each open counted.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest();
const made = { admins: [] as string[], documents: [] as string[], media: [] as string[] };

afterAll(async () => {
  await owner.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`DELETE FROM investor_document_grants WHERE document_id = ANY(${made.documents}::uuid[])`;
    await tx`DELETE FROM investor_documents WHERE id = ANY(${made.documents}::uuid[])`;
    await tx`DELETE FROM media_library WHERE id = ANY(${made.media}::uuid[])`;
    await tx`DELETE FROM admin_users WHERE id = ANY(${made.admins}::uuid[])`;
  });
  await owner.end();
});

const admin = async () => {
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
    VALUES (${`p0871.${randomUUID()}@example.com`}, 'Test IR', 'IR', 'active', 'not-a-real-hash')
    RETURNING id::text AS id`;
  made.admins.push(row!.id);
  return row!.id;
};

/** A document with a file; `gated`, published and its file ready unless told otherwise. */
const document = async (opts: { visibility?: string; status?: string; file?: string } = {}) => {
  return owner.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    const [media] = await tx<{ id: string }[]>`
      INSERT INTO media_library (storage_key, kind, mime_type, bytes, licence, licence_ref, status)
      VALUES (${`cms/${randomUUID()}/deck.pdf`}, 'document', 'application/pdf', 1024, 'owned', 'test',
              ${opts.file ?? 'ready'})
      RETURNING id::text AS id`;
    made.media.push(media!.id);
    const [doc] = await tx<{ id: string }[]>`
      INSERT INTO investor_documents (title, kind, visibility, file_id, status, published_at, slug)
      VALUES ('Synthetic deck', 'deck', ${opts.visibility ?? 'gated'}, ${media!.id}::uuid,
              ${opts.status ?? 'published'}::content_status_t, now(), ${`deck-${randomUUID().slice(0, 8)}`})
      RETURNING id::text AS id`;
    made.documents.push(doc!.id);
    return doc!.id;
  });
};

const grant = async (documentId: string, approver: string, expires = '7 days') => {
  const token = randomBytes(32).toString('base64url');
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO investor_document_grants
      (document_id, recipient_email_hash, approved_by, link_expires_at, token_hash)
    VALUES (${documentId}::uuid, ${sha('fund@example.test')}, ${approver}::uuid,
            now() + ${expires}::interval, ${sha(token)})
    RETURNING id::text AS id`;
  return { id: row!.id, token };
};

const open = async (token: string) => {
  const [row] = await owner<
    { outcome: string; storage_key: string | null; file_name: string | null }[]
  >`
    SELECT outcome, storage_key, file_name FROM open_investor_grant(${sha(token)})`;
  return row!;
};

const opens = async (id: string) => {
  const [row] = await owner<{ count: number; first: boolean; last: boolean }[]>`
    SELECT open_count AS count, opened_at IS NOT NULL AS first, last_opened_at IS NOT NULL AS last
      FROM investor_document_grants WHERE id = ${id}::uuid`;
  return { ...row! };
};

describe.skipIf(!ready)('0291 · investor document grants (P-0871)', () => {
  test('investors.grant_link_days: 7 days, server-only, 1 to 30', async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT value, is_public, value_type, min_value::int AS min, max_value::int AS max, unit
        FROM remote_config WHERE key = 'investors.grant_link_days'`;
    expect({ ...row }).toEqual({
      value: 7,
      is_public: false,
      value_type: 'int',
      min: 1,
      max: 30,
      unit: 'days',
    });
  });

  test('W09: e-mail only, its link carrying the token, its copy marked a placeholder', async () => {
    const [template] = await owner<Record<string, unknown>[]>`
      SELECT channels::text AS channels, deep_link, title_key, body_key FROM notification_templates
       WHERE code = 'W09'`;
    expect({ ...template }).toEqual({
      channels: '{email}',
      deep_link: '/investors/documents/open?token=:token',
      title_key: 'w09.title',
      body_key: 'w09.body',
    });
    const copy = await owner<{ key: string; placeholder: boolean }[]>`
      SELECT key, description LIKE '%PLACEHOLDER (GAP-MOD15-15)%' AS placeholder
        FROM i18n_strings WHERE key IN ('w09.title', 'w09.body') AND locale = 'en' ORDER BY key`;
    expect([...copy]).toEqual([
      { key: 'w09.body', placeholder: true },
      { key: 'w09.title', placeholder: true },
    ]);
  });

  test('open_investor_grant: a definer with a pinned search_path, for the member API only', async () => {
    const sig = 'open_investor_grant(sha256_hash)';
    const [row] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('app_api', ${sig}, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', ${sig}, 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname = 'open_investor_grant' AND x.grantee = 0) AS public,
             (SELECT p.prosecdef FROM pg_proc p WHERE p.proname = 'open_investor_grant') AS definer,
             (SELECT p.proconfig::text FROM pg_proc p WHERE p.proname = 'open_investor_grant')
               = '{"search_path=public, pg_temp"}' AS pinned`;
    expect({ ...row }).toEqual({
      api: true,
      admin: false,
      public: false,
      definer: true,
      pinned: true,
    });
  });

  test('each open is counted (first and last kept) and answers the file; an unknown token is not_found', async () => {
    const approver = await admin();
    const doc = await document();
    const given = await grant(doc, approver);
    expect(await opens(given.id)).toEqual({ count: 0, first: false, last: false });
    const first = await open(given.token);
    expect(first.outcome).toBe('opened');
    expect(first.storage_key).toMatch(/^cms\/[0-9a-f-]+\/deck\.pdf$/);
    expect(first.file_name).toMatch(/^deck-/);
    expect((await open(given.token)).outcome).toBe('opened');
    expect(await opens(given.id)).toEqual({ count: 2, first: true, last: true });
    expect((await open(randomBytes(32).toString('base64url'))).outcome).toBe('not_found');
  });

  test('revoked, past its expiry, or a document no longer grantable: expired, and nothing counted', async () => {
    const approver = await admin();
    const revoked = await grant(await document(), approver);
    await owner`UPDATE investor_document_grants SET revoked_at = now(), revoked_by = ${approver}::uuid,
                       revoke_reason = 'Fund withdrew' WHERE id = ${revoked.id}::uuid`;
    const lapsed = await grant(await document(), approver, '1 second');
    await owner`UPDATE investor_document_grants SET link_expires_at = now() - interval '1 minute',
                       created_at = now() - interval '8 days' WHERE id = ${lapsed.id}::uuid`;
    const madePublic = await grant(await document({ visibility: 'public' }), approver);
    const drafted = await grant(await document({ status: 'draft' }), approver);
    const unready = await grant(await document({ file: 'uploading' }), approver);
    for (const link of [revoked, lapsed, madePublic, drafted, unready]) {
      expect((await open(link.token)).outcome).toBe('expired');
      expect((await opens(link.id)).count).toBe(0);
    }
  });

  test('checks: a revocation needs its reason, and the open count matches its times', async () => {
    const approver = await admin();
    const given = await grant(await document(), approver);
    const codes = [];
    for (const change of [
      owner`UPDATE investor_document_grants SET revoked_at = now() WHERE id = ${given.id}::uuid`,
      owner`UPDATE investor_document_grants SET open_count = 1 WHERE id = ${given.id}::uuid`,
      owner`UPDATE investor_document_grants SET token_hash = NULL WHERE id = ${given.id}::uuid`,
    ]) {
      codes.push(await change.then(() => 'ok').catch((error: { code?: string }) => error.code));
    }
    expect(codes).toEqual(['23514', '23514', '23502']);
  });
});
