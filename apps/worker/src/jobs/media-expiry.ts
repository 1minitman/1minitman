import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { notifyMediaExpired, type MediaExpiry } from '../platform/failure-notifier';
import { defineJob } from '../platform/job';

/*
 * `media.expiry` (MOD-15-WRK-01b, P-0857; TRX-631; [SQL] `media_library.expires_at`, [WEB §6.4];
 * coordinator rulings of 23 Dec 2026, Q3 and Q4). Daily at 02:00 UTC (cron from migration 0255)
 * it looks for library files whose licence or consent has expired (`expires_at` passed, not
 * archived) and for live content that uses them. An item is live while it has a live revision or
 * is published (B2: an item being edited stays live).
 *
 * - Body use takes the item down: a block whose content names the file, a page whose own (inline)
 *   sections do, an article whose body does, a story's image or photos, a press item's logo, file
 *   or attachments. It is archived as the system (as `content.schedule` archives on
 *   `unpublish_at`, through the workflow guard), a `site.publish` run is queued (`unpublish`) and
 *   the editor is told. A page that shows an unpublished block keeps the block's live snapshot
 *   until its next publish; the block's own run rebuilds the site.
 * - A page's Open Graph image or an article's hero (or SEO Open Graph) image does not take the item
 *   down: the export already leaves it out (0255's content_drop_unusable_media), and the editor is
 *   told to replace it.
 *
 * Each notice is `cms.media_expired` (ids only), once per file, item and action. An item the guard
 * refuses to archive is counted and logged, and the others go on.
 *
 * P-0930 (TRX-705): a use is looked for in the item's working row and in its live snapshot (the
 * `content_revisions` row its `live_revision_id` names), as the website build reads the snapshot
 * (0253) and not the row. An item being edited whose published version still shows the file is
 * caught though its draft no longer names it; the same fields are read, by the same keys, in each.
 */

export const MEDIA_EXPIRY_JOB = 'media.expiry';

interface Use {
  entity_type: string;
  entity_id: string;
  media_id: string;
  use: 'body' | 'cover';
  updated_by: string | null;
  version: number;
}

/** Live: published, or a newer draft of an item still live at its snapshot (B2). */
const USES = sql`
  WITH e AS (
    SELECT id, id::text AS t FROM media_library
     WHERE expires_at <= now() AND archived_at IS NULL)
  SELECT 'site_blocks' AS entity_type, x.id::text AS entity_id, e.t AS media_id, 'body' AS use,
         x.updated_by::text AS updated_by, x.version
    FROM site_blocks x JOIN e ON x.content::text LIKE '%' || e.t || '%' WHERE (x.status = 'published' OR x.live_revision_id IS NOT NULL)
  UNION
  SELECT 'site_pages', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM site_pages x JOIN site_page_sections s ON s.page_id = x.id
    JOIN e ON s.inline_content::text LIKE '%' || e.t || '%' WHERE (x.status = 'published' OR x.live_revision_id IS NOT NULL)
  UNION
  SELECT 'journal_articles', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM journal_articles x JOIN e ON x.body::text LIKE '%' || e.t || '%' WHERE (x.status = 'published' OR x.live_revision_id IS NOT NULL)
  UNION
  SELECT 'stories', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM stories x JOIN e ON x.image_id = e.id OR e.id = ANY (x.photo_ids) WHERE (x.status = 'published' OR x.live_revision_id IS NOT NULL)
  UNION
  SELECT 'press_items', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM press_items x
    JOIN e ON x.logo_id = e.id OR x.file_id = e.id OR e.id = ANY (x.attachment_ids)
   WHERE (x.status = 'published' OR x.live_revision_id IS NOT NULL)
  UNION
  SELECT 'site_pages', x.id::text, e.t, 'cover', x.updated_by::text, x.version
    FROM site_pages x JOIN e ON x.og_image_id = e.id WHERE (x.status = 'published' OR x.live_revision_id IS NOT NULL)
  UNION
  SELECT 'journal_articles', x.id::text, e.t, 'cover', x.updated_by::text, x.version
    FROM journal_articles x JOIN e ON x.hero_image_id = e.id OR x.seo ->> 'og_image' = e.t
   WHERE (x.status = 'published' OR x.live_revision_id IS NOT NULL)
  -- P-0930: the same uses in the live snapshot (0253 builds the site from it, not from the row).
  UNION
  SELECT 'site_blocks', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM site_blocks x JOIN content_revisions r ON r.id = x.live_revision_id
    JOIN e ON (r.data -> 'content')::text LIKE '%' || e.t || '%'
  UNION
  SELECT 'site_pages', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM site_pages x JOIN content_revisions r ON r.id = x.live_revision_id
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(r.data -> 'sections') = 'array' THEN r.data -> 'sections'
           ELSE '[]'::jsonb END) AS s(section)
    JOIN e ON (s.section -> 'inline_content')::text LIKE '%' || e.t || '%'
  UNION
  SELECT 'journal_articles', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM journal_articles x JOIN content_revisions r ON r.id = x.live_revision_id
    JOIN e ON (r.data -> 'body')::text LIKE '%' || e.t || '%'
  UNION
  SELECT 'stories', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM stories x JOIN content_revisions r ON r.id = x.live_revision_id
    JOIN e ON r.data ->> 'image_id' = e.t OR coalesce(r.data -> 'photo_ids', '[]'::jsonb) ? e.t
  UNION
  SELECT 'press_items', x.id::text, e.t, 'body', x.updated_by::text, x.version
    FROM press_items x JOIN content_revisions r ON r.id = x.live_revision_id
    JOIN e ON r.data ->> 'logo_id' = e.t OR r.data ->> 'file_id' = e.t
           OR coalesce(r.data -> 'attachment_ids', '[]'::jsonb) ? e.t
  UNION
  SELECT 'site_pages', x.id::text, e.t, 'cover', x.updated_by::text, x.version
    FROM site_pages x JOIN content_revisions r ON r.id = x.live_revision_id
    JOIN e ON r.data ->> 'og_image_id' = e.t
  UNION
  SELECT 'journal_articles', x.id::text, e.t, 'cover', x.updated_by::text, x.version
    FROM journal_articles x JOIN content_revisions r ON r.id = x.live_revision_id
    JOIN e ON r.data ->> 'hero_image_id' = e.t OR r.data -> 'seo' ->> 'og_image' = e.t
  ORDER BY 1, 2, 3, 4`;

/** The tables `USES` names; the only ones archived here. */
const TABLES = new Set(['site_blocks', 'site_pages', 'journal_articles', 'stories', 'press_items']);

export const mediaExpiry = defineJob({
  name: MEDIA_EXPIRY_JOB,
  async handle(_payload, { database, logger }) {
    const uses = (await withWorkerTx(database, (tx) => tx.execute(USES))) as unknown as Use[];
    const archived = new Set<string>();
    let unpublished = 0;
    let refused = 0;
    let notified = 0;
    for (const use of uses) {
      if (!TABLES.has(use.entity_type)) continue;
      const key = `${use.entity_type}:${use.entity_id}`;
      let action: MediaExpiry['action'] = 'image_hidden';
      if (use.use === 'body') {
        action = 'unpublished';
        if (!archived.has(key)) {
          const done = await unpublish(database, use);
          if (done === 'refused') {
            refused += 1;
            logger.warn('media.expiry could not unpublish an item', {
              entity_type: use.entity_type,
              entity_id: use.entity_id,
            });
            continue;
          }
          archived.add(key);
          if (done === 'archived') unpublished += 1;
        }
      }
      const sent = await notifyMediaExpired(database, {
        entityType: use.entity_type,
        entityId: use.entity_id,
        mediaId: use.media_id,
        action,
        editorId: use.updated_by,
      });
      notified += sent.notified;
    }
    logger.info('media expiry checked', { uses: uses.length, unpublished, refused, notified });
  },
});

/** Archives one item and queues its run, in one transaction; 'refused' when the guard says no. */
const unpublish = async (database: Database, use: Use) => {
  try {
    return await withWorkerTx(database, async (tx) => {
      const rows = (await tx.execute(sql`
        UPDATE ${sql.identifier(use.entity_type)} SET status = 'archived'
         WHERE id = ${use.entity_id}::uuid AND status <> 'archived'
        RETURNING version`)) as unknown as { version: number }[];
      if (rows.length === 0) return 'already' as const;
      await tx.execute(sql`
        INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
        VALUES (${use.entity_type}, ${use.entity_id}, ${Math.max(1, Number(rows[0]!.version))},
                'queued', 'unpublish')`);
      return 'archived' as const;
    });
  } catch {
    return 'refused' as const;
  }
};
