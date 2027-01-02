import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { MEDIA_EXPIRED_TYPE } from '../platform/failure-notifier';
import {
  databaseTestsReady,
  lockingSiteQueue,
  migrationUrl,
  SITE_QUEUE_WAIT_MS,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { mediaExpiry } from './media-expiry';

// `media.expiry` (MOD-15-WRK-01b, P-0857; TRX-631; rulings Q3 and Q4) on PostgreSQL: a live item
// whose body uses an expired file is archived through the workflow guard with an `unpublish` run
// queued and its editor told; a page's Open Graph image only tells the editor; drafts never live,
// archived files and files still current are left alone; a second run adds nothing.

const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('media.expiry on PostgreSQL (P-0857)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  let editor = '';
  const run = crypto.randomUUID().slice(0, 8);
  const media: string[] = [];
  const blocks: string[] = [];
  const pages: string[] = [];
  const stories: string[] = [];
  const journals: string[] = [];
  const presses: string[] = [];

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p0857.${run}@example.com`}, 'Test Editor', 'editor', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    editor = a!.id;
  });
  afterAll(async () => {
    const ids = [...blocks, ...pages, ...stories, ...journals, ...presses];
    await owner`DELETE FROM cms_publish_runs WHERE entity_id = ANY(${ids}::text[])`;
    await owner`DELETE FROM admin_notifications WHERE admin_id = ${editor}::uuid`;
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM content_revisions WHERE entity_id = ANY(${ids}::text[])`;
      await tx`DELETE FROM site_blocks WHERE id = ANY(${blocks}::uuid[])`;
      await tx`DELETE FROM site_pages WHERE id = ANY(${pages}::uuid[])`;
      await tx`DELETE FROM stories WHERE id = ANY(${stories}::uuid[])`;
      await tx`DELETE FROM journal_articles WHERE id = ANY(${journals}::uuid[])`;
      await tx`DELETE FROM press_items WHERE id = ANY(${presses}::uuid[])`;
    });
    await owner`DELETE FROM media_library WHERE id = ANY(${media}::uuid[])`;
    await owner`DELETE FROM admin_users WHERE id = ${editor}::uuid`;
    await Promise.all([worker.close(), owner.end()]);
  });

  const file = async (expiresAt: string | null, archived = false) => {
    const id = crypto.randomUUID();
    await owner`
      INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                                 licence_ref, status, expires_at, archived_at)
      VALUES (${id}::uuid, ${`cms/${id}/f.jpg`}, 'image', 'image/jpeg', 1, 'alt.synthetic', 'owned',
              'LOG-1', 'ready', ${expiresAt}::timestamptz,
              ${archived ? new Date().toISOString() : null}::timestamptz)`;
    media.push(id);
    return id;
  };
  const past = () => new Date(Date.now() - 86_400_000).toISOString();
  const future = () => new Date(Date.now() + 86_400_000).toISOString();

  /** A row inserted with triggers off: live (published, with a live revision id) or a draft. */
  const insert = async (query: (tx: postgres.TransactionSql) => Promise<{ id: string }[]>) => {
    const [row] = await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      return query(tx);
    });
    return row!.id;
  };
  const block = async (mediaId: string, live: boolean) => {
    const id = await insert(
      (tx) => tx<{ id: string }[]>`
        INSERT INTO site_blocks (key, locale, kind, content, status, updated_by, published_at,
                                 live_revision_id)
        VALUES (${`p0857_${run}_${blocks.length}`}, 'en', 'rich_text',
                ${JSON.stringify({ image: mediaId })}::text::jsonb,
                ${live ? 'published' : 'draft'}::content_status_t, ${editor}::uuid,
                ${live ? new Date().toISOString() : null}::timestamptz,
                ${live ? crypto.randomUUID() : null}::uuid)
        RETURNING id::text AS id`,
    );
    blocks.push(id);
    return id;
  };
  const statusOf = async (table: string, id: string) => {
    const [row] = await owner<{ status: string; live: boolean }[]>`
      SELECT status::text AS status, live_revision_id IS NOT NULL AS live
        FROM ${owner(table)} WHERE id = ${id}::uuid`;
    return row!;
  };
  const runsOf = (id: string) =>
    owner<{ trigger: string; status: string }[]>`
      SELECT trigger, status FROM cms_publish_runs WHERE entity_id = ${id}`;
  const notices = () =>
    owner<{ title: string; body: string }[]>`
      SELECT title, body FROM admin_notifications
       WHERE admin_id = ${editor}::uuid AND type = ${MEDIA_EXPIRED_TYPE} ORDER BY body`;
  const handle = () => mediaExpiry.handle({}, { database: worker, logger: recordingLogger() });

  test(
    'Q3: body use of an expired file takes the item down with an unpublish run; a cover image only tells the editor; a second run adds nothing',
    lockingSiteQueue('shared', async () => {
      const expired = await file(past());
      const current = await file(future());
      const archivedFile = await file(past(), true);
      const usesExpired = await block(expired, true);
      const draftOnly = await block(expired, false);
      const usesCurrent = await block(current, true);
      const usesArchived = await block(archivedFile, true);
      const page = await insert(
        (tx) => tx<{ id: string }[]>`
        INSERT INTO site_pages (slug, locale, template, title, status, updated_by, published_at,
                                live_revision_id, og_image_id)
        VALUES (${`/p0857-${run}`}, 'en', 'about', 'Synthetic', 'published', ${editor}::uuid, now(),
                ${crypto.randomUUID()}::uuid, ${expired}::uuid)
        RETURNING id::text AS id`,
      );
      pages.push(page);
      const story = await insert(
        (tx) => tx<{ id: string }[]>`
        INSERT INTO stories (slug, locale, title, body_md, status, updated_by, published_at,
                             live_revision_id, image_id, consent_ref, both_consented_at)
        VALUES (${`p0857-${run}`}, 'en', 'Synthetic', 'Body', 'draft', ${editor}::uuid, now(),
                ${crypto.randomUUID()}::uuid, ${expired}::uuid, 'consent-synthetic', now())
        RETURNING id::text AS id`,
      );
      stories.push(story);

      await handle();

      expect(await statusOf('site_blocks', usesExpired)).toEqual({
        status: 'archived',
        live: false,
      });
      expect([...(await runsOf(usesExpired))]).toEqual([
        { trigger: 'unpublish', status: 'queued' },
      ]);
      // B2: a story being edited is still live, so its photo's expiry takes it down too.
      expect(await statusOf('stories', story)).toEqual({ status: 'archived', live: false });
      expect(await statusOf('site_blocks', draftOnly)).toEqual({ status: 'draft', live: false });
      expect((await statusOf('site_blocks', usesCurrent)).status).toBe('published');
      expect((await statusOf('site_blocks', usesArchived)).status).toBe('published');
      expect((await statusOf('site_pages', page)).status).toBe('published');
      expect([...(await runsOf(page))]).toEqual([]);

      const sent = [...(await notices())];
      expect(sent).toEqual([
        {
          title: 'site_blocks',
          body: `Media ${expired} expired: site_blocks ${usesExpired} was unpublished.`,
        },
        {
          title: 'site_pages',
          body: `Media ${expired} expired: site_pages ${page} shows no image until it is replaced.`,
        },
        {
          title: 'stories',
          body: `Media ${expired} expired: stories ${story} was unpublished.`,
        },
      ]);

      await handle();
      expect([...(await notices())]).toHaveLength(3);
      expect([...(await runsOf(usesExpired))]).toHaveLength(1);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'review of #857: a live story whose expired file is one of its photos (photo_ids) is taken down too',
    lockingSiteQueue('shared', async () => {
      const expired = await file(past());
      const story = await insert(
        (tx) => tx<{ id: string }[]>`
        INSERT INTO stories (slug, locale, title, body_md, status, updated_by, published_at,
                             live_revision_id, photo_ids, consent_scopes, consent_ref,
                             both_consented_at)
        VALUES (${`p0857-photo-${run}`}, 'en', 'Synthetic', 'Body', 'published', ${editor}::uuid,
                now(), ${crypto.randomUUID()}::uuid, ARRAY[${expired}::uuid],
                '{text,photos}', 'consent-synthetic', now())
        RETURNING id::text AS id`,
      );
      stories.push(story);
      await handle();
      expect(await statusOf('stories', story)).toEqual({ status: 'archived', live: false });
      expect([...(await runsOf(story))]).toEqual([{ trigger: 'unpublish', status: 'queued' }]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  /** A live revision of `table`'s item `id` holding `data`; answers the revision's id. */
  const revision = async (table: string, id: string, data: object) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO content_revisions (entity_type, entity_id, version, kind, status, data, created_by)
      VALUES (${table}, ${id}, 1, 'publish', 'published', ${JSON.stringify(data)}::text::jsonb,
              ${editor}::uuid)
      RETURNING id::text AS id`;
    return row!.id;
  };

  test(
    'P-0930: a live block whose draft no longer names the expired file but whose live snapshot does is taken down',
    lockingSiteQueue('shared', async () => {
      const expired = await file(past());
      const fresh = await file(future());
      const id = await block(fresh, true);
      // The editor swapped the file in the draft; the published snapshot still shows the old one.
      const live = await revision('site_blocks', id, { content: { image: expired } });
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE site_blocks SET live_revision_id = ${live}::uuid WHERE id = ${id}::uuid`;
      });
      await handle();
      expect(await statusOf('site_blocks', id)).toEqual({ status: 'archived', live: false });
      expect([...(await runsOf(id))]).toEqual([{ trigger: 'unpublish', status: 'queued' }]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    "P-0930: a live page whose snapshot's inline section names the expired file is taken down; one whose snapshot does not is left",
    lockingSiteQueue('shared', async () => {
      const expired = await file(past());
      const page = async (sections: object[]) => {
        const id = await insert(
          (tx) => tx<{ id: string }[]>`
          INSERT INTO site_pages (slug, locale, template, title, status, updated_by, published_at)
          VALUES (${`/p0930-${run}-${pages.length}`}, 'en', 'generic', 'Synthetic', 'published',
                  ${editor}::uuid, now())
          RETURNING id::text AS id`,
        );
        pages.push(id);
        const live = await revision('site_pages', id, { title: 'Synthetic', sections });
        await owner.begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`UPDATE site_pages SET live_revision_id = ${live}::uuid WHERE id = ${id}::uuid`;
        });
        return id;
      };
      const showing = await page([
        { position: 1, inline_content: { kind: 'rich_text', content: { image: expired } } },
      ]);
      const clear = await page([{ position: 1, block_id: crypto.randomUUID() }]);
      await handle();
      expect(await statusOf('site_pages', showing)).toEqual({ status: 'archived', live: false });
      expect((await statusOf('site_pages', clear)).status).toBe('published');
    }),
    SITE_QUEUE_WAIT_MS,
  );

  /**
   * A live item of `table` whose working row names no file, its `live_revision_id` pointing at a
   * snapshot holding `data`. Answers the item's id.
   */
  const liveWithSnapshot = async (table: string, data: object) => {
    const n = journals.length + presses.length + stories.length + blocks.length + pages.length;
    const slug = `p0930-${run}-snap-${n}`;
    const id = await insert((tx) => {
      switch (table) {
        case 'site_blocks':
          return tx<{ id: string }[]>`
            INSERT INTO site_blocks (key, locale, kind, content, status, updated_by, published_at)
            VALUES (${`p0930_${run}_snap_${n}`}, 'en', 'rich_text', '{}'::jsonb, 'published',
                    ${editor}::uuid, now())
            RETURNING id::text AS id`;
        case 'site_pages':
          return tx<{ id: string }[]>`
            INSERT INTO site_pages (slug, locale, template, title, status, updated_by, published_at)
            VALUES (${`/${slug}`}, 'en', 'generic', 'Synthetic', 'published', ${editor}::uuid, now())
            RETURNING id::text AS id`;
        case 'journal_articles':
          return tx<{ id: string }[]>`
            INSERT INTO journal_articles (slug, locale, title, excerpt, category_id, status,
                                          updated_by, published_at)
            VALUES (${slug}, 'en', 'Synthetic', 'Synthetic',
                    (SELECT id FROM journal_categories ORDER BY id LIMIT 1), 'published',
                    ${editor}::uuid, now())
            RETURNING id::text AS id`;
        case 'stories':
          return tx<{ id: string }[]>`
            INSERT INTO stories (slug, locale, title, body_md, status, updated_by, consent_ref,
                                 both_consented_at)
            VALUES (${slug}, 'en', 'Synthetic', 'Body', 'draft', ${editor}::uuid,
                    'consent-synthetic', now())
            RETURNING id::text AS id`;
        case 'press_items':
          return tx<{ id: string }[]>`
            INSERT INTO press_items (kind, title, status, updated_by, published_at)
            VALUES ('kit', 'Synthetic', 'published', ${editor}::uuid, now())
            RETURNING id::text AS id`;
        default:
          throw new Error(`no fixture for ${table}`);
      }
    });
    ({
      site_blocks: blocks,
      site_pages: pages,
      journal_articles: journals,
      stories,
      press_items: presses,
    })[table as 'stories'].push(id);
    const live = await revision(table, id, data);
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE ${owner(table)} SET live_revision_id = ${live}::uuid WHERE id = ${id}::uuid`;
    });
    return id;
  };

  // Review of #988: one row per snapshot branch of `USES`. The expired file is named only at that
  // JSON path of the live revision (the working row names nothing), so each row fails alone if its
  // branch is dropped. A body use takes the item down; a cover use only tells the editor.
  const SNAPSHOT_BRANCHES: [string, string, 'body' | 'cover', (file: string) => object][] = [
    ['block content', 'site_blocks', 'body', (f) => ({ content: { image: f } })],
    [
      'page inline section',
      'site_pages',
      'body',
      (f) => ({ sections: [{ position: 1, inline_content: { content: { image: f } } }] }),
    ],
    [
      'journal body',
      'journal_articles',
      'body',
      (f) => ({ body: [{ type: 'image', media_id: f }] }),
    ],
    ['story image_id', 'stories', 'body', (f) => ({ image_id: f })],
    ['story photo_ids', 'stories', 'body', (f) => ({ photo_ids: [f] })],
    ['press logo_id', 'press_items', 'body', (f) => ({ logo_id: f })],
    ['press file_id', 'press_items', 'body', (f) => ({ file_id: f })],
    ['press attachment_ids', 'press_items', 'body', (f) => ({ attachment_ids: [f] })],
    ['page og_image_id', 'site_pages', 'cover', (f) => ({ og_image_id: f })],
    ['journal hero_image_id', 'journal_articles', 'cover', (f) => ({ hero_image_id: f })],
    ['journal seo.og_image', 'journal_articles', 'cover', (f) => ({ seo: { og_image: f } })],
  ];

  for (const [name, table, use, data] of SNAPSHOT_BRANCHES) {
    test(
      `P-0930 snapshot branch, ${name}: an expired file named only in the live revision is caught (${use})`,
      lockingSiteQueue('shared', async () => {
        const expired = await file(past());
        const id = await liveWithSnapshot(table, data(expired));
        await handle();
        const mine = [...(await notices())].filter((n) => n.body.includes(expired));
        if (use === 'body') {
          expect((await statusOf(table, id)).status).toBe('archived');
          expect([...(await runsOf(id))]).toEqual([{ trigger: 'unpublish', status: 'queued' }]);
          expect(mine).toEqual([
            { title: table, body: `Media ${expired} expired: ${table} ${id} was unpublished.` },
          ]);
        } else {
          expect((await statusOf(table, id)).status).toBe('published');
          expect([...(await runsOf(id))]).toEqual([]);
          expect(mine).toEqual([
            {
              title: table,
              body: `Media ${expired} expired: ${table} ${id} shows no image until it is replaced.`,
            },
          ]);
        }
      }),
      SITE_QUEUE_WAIT_MS,
    );
  }
});
