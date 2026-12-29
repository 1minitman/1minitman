import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0344_story_photo_promotion.sql (P-1187, TRX-961): media_library's two source
// columns, the one-way CHECK (a story source names its upload), the unique upload, the foreign key
// to stories with ON DELETE SET NULL, and that no grant was needed (app_admin_api writes every
// table a promotion touches; app_worker deletes library rows). Rows are written in a rolled-back
// transaction. The promotion itself is proven through the API (cms/story-photos.integration.test.ts)
// and the withdrawal through the worker (retention/cms-media.integration.test.ts).

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

class Rollback extends Error {}

/** Runs `body` in a transaction that is always rolled back; answers what `body` answered. */
const rolledBack = async <T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let out: T | undefined;
  await owner
    .begin(async (tx) => {
      out = await body(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return out as T;
};

/** The SQLSTATE of what `body` throws inside a savepoint, or 'ok'. */
const outcome = async (tx: postgres.TransactionSql, body: () => Promise<unknown>) => {
  try {
    await tx.savepoint(() => body());
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

describe.skipIf(!ready)('0344 · story photo promotion sources (P-1187)', () => {
  test('two nullable uuid columns, the CHECK, the unique index and the foreign key exist', async () => {
    const columns = await owner<{ name: string; type: string; nullable: string }[]>`
      SELECT column_name AS name, data_type AS type, is_nullable AS nullable
        FROM information_schema.columns
       WHERE table_name = 'media_library' AND column_name IN ('source_upload_id', 'source_story_id')
       ORDER BY column_name`;
    expect(columns.map((c) => ({ ...c }))).toEqual([
      { name: 'source_story_id', type: 'uuid', nullable: 'YES' },
      { name: 'source_upload_id', type: 'uuid', nullable: 'YES' },
    ]);
    const constraints = await owner<{ name: string; definition: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = 'media_library'::regclass
         AND conname IN ('ck_media_library_story_source', 'fk_media_library_source_story')
       ORDER BY conname`;
    expect(constraints.map((c) => ({ ...c }))).toEqual([
      {
        name: 'ck_media_library_story_source',
        definition: 'CHECK (((source_story_id IS NULL) OR (source_upload_id IS NOT NULL)))',
      },
      {
        name: 'fk_media_library_source_story',
        definition: 'FOREIGN KEY (source_story_id) REFERENCES stories(id) ON DELETE SET NULL',
      },
    ]);
    const indexes = await owner<{ name: string; definition: string }[]>`
      SELECT indexname AS name, indexdef AS definition FROM pg_indexes
       WHERE tablename = 'media_library'
         AND indexname IN ('uq_media_library_source_upload', 'idx_media_library_source_story')
       ORDER BY indexname`;
    expect(indexes.map((i) => i.name)).toEqual([
      'idx_media_library_source_story',
      'uq_media_library_source_upload',
    ]);
    expect(indexes[1]!.definition).toContain('CREATE UNIQUE INDEX');
    expect(indexes[1]!.definition).toContain('WHERE (source_upload_id IS NOT NULL)');
  });

  test('the CHECK, the unique upload and ON DELETE SET NULL, on rows', async () => {
    const result = await rolledBack(async (tx) => {
      const [story] = await tx<{ id: string }[]>`
        INSERT INTO stories (slug, locale, title, body_md, consent_scopes)
        VALUES (${`p1187-${crypto.randomUUID().slice(0, 8)}`}, 'en', 'Synthetic', 'Body',
                '{text,photos}')
        RETURNING id::text AS id`;
      const upload = crypto.randomUUID();
      const insert = (source: { upload: string | null; story: string | null }) => {
        const id = crypto.randomUUID();
        return tx`
          INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                                     licence_ref, source_upload_id, source_story_id)
          VALUES (${id}::uuid, ${`cms/${id}/story-photo-1.jpg`}, 'image', 'image/jpeg', 3,
                  'alt.synthetic', 'owned', 'LOG-1', ${source.upload}::uuid,
                  ${source.story}::uuid)`;
      };
      const plain = await outcome(tx, () => insert({ upload: null, story: null }));
      const promoted = await outcome(tx, () => insert({ upload, story: story!.id }));
      const storyOnly = await outcome(tx, () => insert({ upload: null, story: story!.id }));
      const twice = await outcome(tx, () => insert({ upload, story: story!.id }));
      const noStory = await outcome(tx, () =>
        insert({ upload: crypto.randomUUID(), story: crypto.randomUUID() }),
      );
      await tx`DELETE FROM stories WHERE id = ${story!.id}::uuid`;
      const [after] = await tx<{ upload: string | null; story: string | null }[]>`
        SELECT source_upload_id::text AS upload, source_story_id::text AS story
          FROM media_library WHERE source_upload_id = ${upload}::uuid`;
      // With its story gone, the upload still cannot be promoted again.
      const again = await outcome(tx, () => insert({ upload, story: null }));
      return { plain, promoted, storyOnly, twice, noStory, after: { ...after! }, upload, again };
    });
    expect(result).toEqual({
      plain: 'ok',
      promoted: 'ok',
      storyOnly: '23514',
      twice: '23505',
      noStory: '23503',
      after: { upload: result.upload, story: null },
      upload: result.upload,
      again: '23505',
    });
  });

  test('no grant change: app_admin_api writes what a promotion touches; app_worker deletes library rows', async () => {
    const [row] = await owner<Record<string, boolean>[]>`
      SELECT has_table_privilege('app_admin_api', 'media_library', 'INSERT') AS media_insert,
             has_table_privilege('app_admin_api', 'media_library', 'DELETE') AS media_delete,
             has_column_privilege('app_admin_api', 'media_library', 'source_upload_id', 'INSERT')
               AS media_source_upload,
             has_column_privilege('app_admin_api', 'media_library', 'source_story_id', 'SELECT')
               AS media_source_story,
             has_table_privilege('app_admin_api', 'web_uploads', 'UPDATE') AS uploads_lock,
             has_column_privilege('app_admin_api', 'story_consents', 'story_id', 'UPDATE')
               AS consents_link,
             has_table_privilege('app_admin_api', 'stories', 'UPDATE') AS stories_update,
             has_table_privilege('app_worker', 'media_library', 'DELETE') AS worker_delete,
             has_column_privilege('app_worker', 'media_library', 'source_story_id', 'SELECT')
               AS worker_source_story`;
    expect({ ...row }).toEqual({
      media_insert: true,
      media_delete: true,
      media_source_upload: true,
      media_source_story: true,
      uploads_lock: true,
      consents_link: true,
      stories_update: true,
      worker_delete: true,
      worker_source_story: true,
    });
  });
});
