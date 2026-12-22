import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0237_cms_media_library.sql (P-0769, TRX-544, MOD-15 rules 6 and 15) on a real
// database: a new media item starts `uploading` at version 1 with no digest; the status and digest
// take only their values; a key outside `cms/` (a member's `u/...`) is refused (rule 15); rule 6's
// CHECKs still refuse an item with no alt text, no licence reference, a real person without
// consent, or a model-release licence without the release; and the two upload-limit keys are
// seeded server-only with the approved values. Every row is written in a transaction rolled back.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

/** Runs `fn` in a transaction that is always rolled back; its value, or the error it threw. */
const rolledBack = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>) => {
  let out: { value?: T; error?: string } = {};
  try {
    await owner.begin(async (tx) => {
      try {
        out = { value: await fn(tx) };
      } catch (error) {
        const { code, constraint_name: constraint } = error as {
          code?: string;
          constraint_name?: string;
        };
        out = { error: `${code} ${constraint ?? ''}`.trim() };
      }
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out;
};

const item = (over: Record<string, unknown> = {}) => ({
  storage_key: `cms/${randomUUID()}/synthetic.png`,
  kind: 'image',
  mime_type: 'image/png',
  bytes: 120,
  alt_text_key: 'alt.synthetic',
  decorative: false,
  licence: 'owned',
  licence_ref: 'LOG-0237',
  consent_ref: null,
  model_release_ref: null,
  is_real_member_or_model: false,
  ...over,
});

const insert = (over: Record<string, unknown> = {}) =>
  rolledBack(async (tx) => {
    const values = item(over);
    const [row] = await tx`
      INSERT INTO media_library ${tx(values)}
      RETURNING status, version, sha256, (updated_at IS NOT NULL) AS stamped`;
    return { ...row };
  });

describe.skipIf(!ready)('0237 · the media library for the admin API (P-0769)', () => {
  test('a new item is uploading at version 1, with no digest and a change time', async () => {
    expect(await insert()).toEqual({
      value: { status: 'uploading', version: 1, sha256: null, stamped: true },
    });
    expect(await insert({ status: 'ready', sha256: 'a'.repeat(64) })).toMatchObject({
      value: { status: 'ready', sha256: 'a'.repeat(64) },
    });
  });

  test('the status, the digest and the version take only their values', async () => {
    expect(await insert({ status: 'processed' })).toEqual({
      error: '23514 ck_media_library_status',
    });
    expect(await insert({ sha256: 'ABC' })).toEqual({ error: '23514 ck_media_library_sha256' });
    expect(await insert({ version: 0 })).toEqual({ error: '23514 ck_media_library_version' });
  });

  test('rule 15: only the CMS’s own keys; a member’s media key is refused', async () => {
    expect(await insert({ storage_key: `u/${randomUUID()}/${randomUUID()}/review.jpg` })).toEqual({
      error: '23514 ck_media_library_cms_key',
    });
    expect(await insert({ storage_key: `privacy/${randomUUID()}` })).toEqual({
      error: '23514 ck_media_library_cms_key',
    });
    // Exactly cms/{uuid}/{file name}: no climbing out of cms/ by a `..` segment, no deeper path,
    // no name that is not the contract's (#807 review).
    for (const key of [
      `cms/../u/${randomUUID()}/x.jpg`,
      `cms/${randomUUID()}/../../u/x.jpg`,
      `cms/${randomUUID()}/a/b.png`,
      `cms/not-a-uuid/x.png`,
      `cms/${randomUUID()}/.hidden`,
      `cms/${randomUUID()}/`,
    ]) {
      expect({ key, result: await insert({ storage_key: key }) }).toEqual({
        key,
        result: { error: '23514 ck_media_library_cms_key' },
      });
    }
    // And it was validated: no existing row escaped it (a test database has none outside cms/).
    const [row] = await owner<{ validated: boolean }[]>`
      SELECT convalidated AS validated FROM pg_constraint WHERE conname = 'ck_media_library_cms_key'`;
    expect(row!.validated).toBe(true);
  });

  test('rule 6: alt text or decorative, a licence reference, consent, a release for a model licence', async () => {
    const refused = async (over: Record<string, unknown>) => (await insert(over)).error;
    expect(await refused({ alt_text_key: null })).toMatch(/^23514/);
    expect(await refused({ alt_text_key: null, decorative: true })).toBeUndefined();
    expect(await refused({ licence_ref: null })).toMatch(/^23514/);
    expect(
      await refused({ licence_ref: null, licence_url: 'https://example.test/licence' }),
    ).toBeUndefined();
    expect(await refused({ is_real_member_or_model: true })).toMatch(/^23514/);
    expect(
      await refused({ is_real_member_or_model: true, consent_ref: 'CONSENT-1' }),
    ).toBeUndefined();
    expect(await refused({ licence: 'model_release' })).toMatch(/^23514/);
    expect(
      await refused({ licence: 'model_release', model_release_ref: 'RELEASE-1' }),
    ).toBeUndefined();
  });

  test('the upload limits are seeded server-only with the approved values', async () => {
    const rows = await owner<{ key: string; value: unknown; is_public: boolean; group: string }[]>`
      SELECT key, value, is_public, group_key AS group FROM remote_config
       WHERE key IN ('cms.media.mime_types', 'cms.media.max_bytes') ORDER BY key`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      {
        key: 'cms.media.max_bytes',
        value: { image: 10485760, illustration: 5242880, video: 104857600, document: 20971520 },
        is_public: false,
        group: 'cms',
      },
      {
        key: 'cms.media.mime_types',
        value: {
          image: ['image/jpeg', 'image/png', 'image/webp'],
          illustration: ['image/png', 'image/webp'],
          video: ['video/mp4'],
          document: ['application/pdf'],
        },
        is_public: false,
        group: 'cms',
      },
    ]);
  });
});
