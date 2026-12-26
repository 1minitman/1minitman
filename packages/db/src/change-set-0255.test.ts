import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0255_cms_media_processing.sql (P-0857, TRX-631) on a real database: the
// processing columns and their CHECKs, the two jobs' cron, and the export leaving out a page's
// Open Graph image or an article's hero that is no longer usable (expired, archived, internal, not
// ready, or an image not processed), with 0253's grants kept. Writes are rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);

type Tx = postgres.TransactionSql;
class Rollback extends Error {}

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};
const attempt = async (body: (tx: Tx) => Promise<unknown>) => {
  try {
    await rolledBack(body);
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? 'error';
  }
};

const media = async (tx: Tx, over: Record<string, unknown> = {}) => {
  const id = crypto.randomUUID();
  const row = {
    kind: 'image',
    status: 'ready',
    processed: true,
    expires_at: null as string | null,
    archived: false,
    internal_only: false,
    ...over,
  };
  await tx`
    INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                               licence_ref, status, processed_at, expires_at, archived_at,
                               internal_only)
    VALUES (${id}::uuid, ${`cms/${id}/f.jpg`}, ${row.kind as string}, 'image/jpeg', 1, 'alt.x',
            'owned', 'LOG-1', ${row.status as string},
            ${row.processed ? new Date().toISOString() : null}::timestamptz,
            ${row.expires_at}::timestamptz,
            ${row.archived ? new Date().toISOString() : null}::timestamptz,
            ${row.internal_only as boolean})`;
  return id;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0255 · CMS media processing (P-0857)', () => {
  test('the processing columns: attempts 0 to 3, the error a short code, defaults for a new item', async () => {
    const fresh = await rolledBack(async (tx) => {
      const id = await media(tx, { processed: false });
      const [row] = await tx<Record<string, unknown>[]>`
        SELECT processed_at, processing_attempts, last_error, next_attempt_at
          FROM media_library WHERE id = ${id}::uuid`;
      return row;
    });
    expect(fresh).toEqual({
      processed_at: null,
      processing_attempts: 0,
      last_error: null,
      next_attempt_at: null,
    });
    const set = (sql: string) =>
      attempt(async (tx) => {
        const id = await media(tx);
        await tx.unsafe(`UPDATE media_library SET ${sql} WHERE id = '${id}'`);
      });
    expect(await set('processing_attempts = 3')).toBe('ok');
    expect(await set('processing_attempts = 4')).toBe('23514');
    expect(await set('processing_attempts = -1')).toBe('23514');
    expect(await set(`last_error = 'object_missing'`)).toBe('ok');
    expect(await set(`last_error = 'cms/abc/secret-name.jpg'`)).toBe('23514');
    expect(await set(`last_error = '${'a'.repeat(41)}'`)).toBe('23514');
  });

  test('cron: cms.media.process every minute, media.expiry daily at 02:00 UTC', async () => {
    const rows = await owner<{ name: string; cron: string; schedule: string }[]>`
      SELECT name, cron, schedule FROM worker_jobs
       WHERE name IN ('cms.media.process', 'media.expiry') ORDER BY name`;
    expect([...rows]).toEqual([
      {
        name: 'cms.media.process',
        cron: '* * * * *',
        schedule: 'every minute (completed uploads)',
      },
      { name: 'media.expiry', cron: '0 2 * * *', schedule: 'daily' },
    ]);
  });

  test('Q3: the export nulls a page Open Graph image or an article hero that is no longer usable, and keeps a usable one', async () => {
    const seen = await rolledBack(async (tx) => {
      const usable = await media(tx);
      const cases: Record<string, string> = {
        usable,
        expired: await media(tx, { expires_at: '2020-01-01T00:00:00Z' }),
        archived: await media(tx, { archived: true }),
        internal: await media(tx, { internal_only: true }),
        uploading: await media(tx, { status: 'uploading', processed: false }),
        unprocessed: await media(tx, { processed: false }),
        unprocessedVideo: await media(tx, { kind: 'video', processed: false }),
      };
      const out: Record<string, unknown> = {};
      for (const [name, id] of Object.entries(cases)) {
        const [row] = await tx<{ data: Record<string, unknown> }[]>`
          SELECT content_drop_unusable_media('site_pages',
                   jsonb_build_object('og_image_id', ${id}::text, 'title', 'Kept')) AS data`;
        out[name] = row!.data.og_image_id;
      }
      const [article] = await tx<{ data: Record<string, unknown> }[]>`
        SELECT content_drop_unusable_media('journal_articles', jsonb_build_object(
                 'hero_image_id', ${cases.expired!}::text,
                 'seo', jsonb_build_object('og_image', ${cases.expired!}::text, 'title', 'S'))) AS data`;
      const [kept] = await tx<{ data: Record<string, unknown> }[]>`
        SELECT content_drop_unusable_media('journal_articles', jsonb_build_object(
                 'hero_image_id', ${usable}::text,
                 'seo', jsonb_build_object('og_image', ${usable}::text))) AS data`;
      const [story] = await tx<{ data: Record<string, unknown> }[]>`
        SELECT content_drop_unusable_media('stories',
                 jsonb_build_object('image_id', ${cases.expired!}::text)) AS data`;
      return { out, cases, article: article!.data, kept: kept!.data, story: story!.data };
    });
    expect(seen.out).toEqual({
      usable: seen.cases.usable,
      expired: null,
      archived: null,
      internal: null,
      uploading: null,
      unprocessed: null,
      // Since 0318 (P-1054, M9): a video without renditions (not sanitised) is not usable either.
      unprocessedVideo: null,
    });
    expect(seen.article).toEqual({ hero_image_id: null, seo: { og_image: null, title: 'S' } });
    expect(seen.kept).toEqual({
      hero_image_id: seen.cases.usable,
      seo: { og_image: seen.cases.usable },
    });
    // A story's image is body use: media.expiry takes the story down rather than hide the image.
    expect(seen.story).toEqual({ image_id: seen.cases.expired });
  });

  test('review of #857: the export lists an image or illustration only once processed; other kinds as before', async () => {
    const seen = await rolledBack(async (tx) => {
      const ids = {
        processedImage: await media(tx),
        unprocessedImage: await media(tx, { processed: false }),
        unprocessedIllustration: await media(tx, { kind: 'illustration', processed: false }),
        unprocessedVideo: await media(tx, { kind: 'video', processed: false }),
      };
      await tx.unsafe('SAVEPOINT s');
      await tx.unsafe('SET LOCAL ROLE app_api');
      const rows = await tx<{ entity_id: string }[]>`
        SELECT entity_id FROM content_live_export('en') WHERE entity_type = 'media_library'`;
      await tx.unsafe('RESET ROLE');
      const listed = new Set(rows.map((r) => r.entity_id));
      return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, listed.has(id)]));
    });
    expect(seen).toEqual({
      processedImage: true,
      unprocessedImage: false,
      unprocessedIllustration: false,
      // Since 0318 (P-1054, M9): a video is listed only once sanitised (renditions made).
      unprocessedVideo: false,
    });
  });

  test('through the export as the member API: a live page keeps its text and loses an expired Open Graph image', async () => {
    const seen = await rolledBack(async (tx) => {
      const [people] = await tx<{ editor: string; approver: string }[]>`
        WITH a AS (
          INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
          VALUES (${`p0857-e-${run}@1minit.com`}, 'Synthetic Editor', 'Editor', 'active', 'synthetic'),
                 (${`p0857-a-${run}@1minit.com`}, 'Synthetic Approver', 'Approver', 'active', 'synthetic')
          RETURNING id, email)
        SELECT (SELECT id::text FROM a WHERE email LIKE 'p0857-e-%') AS editor,
               (SELECT id::text FROM a WHERE email LIKE 'p0857-a-%') AS approver`;
      const og = await media(tx);
      const [page] = await tx<{ id: string }[]>`
        INSERT INTO site_pages (slug, locale, template, title, og_image_id)
        VALUES (${`/p0857-${run}`}, 'en', 'about', 'Live words', ${og}::uuid) RETURNING id::text AS id`;
      await tx`UPDATE site_pages SET status = 'in_review', updated_by = ${people!.editor}::uuid WHERE id = ${page!.id}::uuid`;
      await tx`UPDATE site_pages SET status = 'approved', approved_by = ${people!.approver}::uuid WHERE id = ${page!.id}::uuid`;
      await tx`UPDATE site_pages SET status = 'published', published_by = ${people!.approver}::uuid WHERE id = ${page!.id}::uuid`;
      const read = async () => {
        await tx.unsafe('SAVEPOINT s');
        await tx.unsafe('SET LOCAL ROLE app_api');
        const rows = await tx<{ data: Record<string, unknown> }[]>`
          SELECT data FROM content_live_export('en')
           WHERE entity_type = 'site_pages' AND entity_id = ${page!.id}`;
        await tx.unsafe('RESET ROLE');
        return rows[0]!.data;
      };
      const before = await read();
      await tx`UPDATE media_library SET expires_at = now() - interval '1 minute' WHERE id = ${og}::uuid`;
      const after = await read();
      return { og, before, after };
    });
    expect(seen.before).toMatchObject({ title: 'Live words', og_image_id: seen.og });
    expect(seen.after).toMatchObject({ title: 'Live words', og_image_id: null });
  });

  test("0253 grants kept: only the member API executes the export; the new helper is nobody's", async () => {
    const [grants] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('app_api', 'content_live_export(text)', 'EXECUTE') AS export_api,
             has_function_privilege('app_admin_api', 'content_live_export(text)', 'EXECUTE') AS export_admin,
             has_function_privilege('app_api', 'content_drop_unusable_media(text, jsonb)', 'EXECUTE') AS helper_api,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname IN ('content_live_export', 'content_drop_unusable_media')
                        AND x.grantee = 0) AS public,
             (SELECT p.prosecdef FROM pg_proc p WHERE p.proname = 'content_live_export') AS definer,
             (SELECT p.proconfig::text FROM pg_proc p WHERE p.proname = 'content_live_export')
               = '{"search_path=public, pg_temp"}' AS pinned`;
    expect({ ...grants }).toEqual({
      export_api: true,
      export_admin: false,
      helper_api: false,
      public: false,
      definer: true,
      pinned: true,
    });
  });
});
