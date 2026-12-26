import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0319_cms_media_purge.sql (P-1070, TRX-846) on a real database: the two
// retention keys and their bounds, media_library_live_uses() and its verdicts, its definer,
// search_path and worker-only grant, the archived_at index, and a second run changing nothing.
// Every case runs as the owner in a transaction rolled back at its end.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const run = randomUUID().slice(0, 8);
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0319_cms_media_purge.sql'),
  'utf8',
);
const KEYS = ['retention.cms_archived_media_days', 'retention.story_withdrawn_media_hours'];

type Tx = postgres.TransactionSql;
class Rollback extends Error {}

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      // Fixtures skip the workflow triggers and the deferred live_revision_id check.
      await tx`SET LOCAL session_replication_role = replica`;
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** An archived library item. */
const item = async (tx: Tx) => {
  const id = randomUUID();
  await tx`
    INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                               licence_ref, status, archived_at)
    VALUES (${id}::uuid, ${`cms/${id}/f.jpg`}, 'image', 'image/jpeg', 1, 'alt.synthetic', 'owned',
            'LOG-1', 'ready', now())`;
  return id;
};
let n = 0;
/** A block whose working row holds `content`; live (published) or a draft; its live snapshot. */
const block = async (
  tx: Tx,
  content: object,
  status: 'published' | 'draft' | 'approved' | 'scheduled',
  live?: object,
  approvedBy?: string,
) => {
  n += 1;
  const revision = live ? randomUUID() : null;
  // Approved and scheduled rows name their approver; a scheduled one its publish time (the
  // workflow CHECKs of the baseline).
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO site_blocks (key, locale, kind, content, status, published_at, live_revision_id,
                             approved_by, publish_at)
    VALUES (${`p1070_${run}_${n}`}, 'en', 'rich_text', ${JSON.stringify(content)}::text::jsonb,
            ${status}::content_status_t, ${status === 'published' ? new Date().toISOString() : null}::timestamptz,
            ${revision}::uuid, ${approvedBy ?? null}::uuid,
            ${status === 'scheduled' ? new Date(Date.now() + 86_400_000).toISOString() : null}::timestamptz)
    RETURNING id::text AS id`;
  if (live) {
    await tx`
      INSERT INTO content_revisions (id, entity_type, entity_id, version, kind, status, data)
      VALUES (${revision}::uuid, 'site_blocks', ${row!.id}, 1, 'publish', 'published',
              ${JSON.stringify(live)}::text::jsonb)`;
  }
  return row!.id;
};
const uses = async (tx: Tx, id: string) => {
  const [row] = await tx<{ live: boolean }[]>`SELECT media_library_live_uses(${id}::uuid) AS live`;
  return row!.live;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0319 · the CMS media purge (P-1070)', () => {
  test('the two keys: server-only, bounded, group privacy; the hours set to 24, the days unset (counsel)', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key, source_ref, description
        FROM remote_config WHERE key IN ${owner(KEYS)} ORDER BY key`;
    expect(rows.map(({ description: _d, ...row }) => row)).toEqual([
      {
        key: 'retention.cms_archived_media_days',
        value: null,
        value_type: 'int',
        is_public: false,
        min: 30,
        max: 3650,
        unit: 'days',
        group_key: 'privacy',
        source_ref: 'TRX-846; DB-06 silent: counsel',
      },
      {
        key: 'retention.story_withdrawn_media_hours',
        value: 24,
        value_type: 'int',
        is_public: false,
        min: 1,
        max: 720,
        unit: 'hours',
        group_key: 'privacy',
        source_ref: 'TRX-846; story_consents retention (24 h)',
      },
    ]);
    expect(rows.map((row) => String(row.description))).toEqual([
      expect.stringContaining('set by counsel'),
      expect.stringContaining('Owner to confirm'),
    ]);
  });

  test('media_library_live_uses(): true for a live working row, a live snapshot, and an approved or scheduled item (review of #1045); false for a draft-only, an unused or an archived-only item', async () => {
    const seen = await rolledBack(async (tx) => {
      const [workingRow, snapshot, draftOnly, unused, investor, author, approved, scheduled] = [
        await item(tx),
        await item(tx),
        await item(tx),
        await item(tx),
        await item(tx),
        await item(tx),
        await item(tx),
        await item(tx),
      ];
      await block(tx, { image: workingRow }, 'published');
      // The draft no longer names it; the published snapshot still does.
      await block(tx, { image: 'none' }, 'draft', { content: { image: snapshot } });
      await block(tx, { image: draftOnly }, 'draft');
      // About to go live: content_run_schedule() publishes without the validator's rule 6.
      const [admin] = await tx<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        VALUES (${`p1070.${run}@example.invalid`}, 'Synthetic Admin', 'approver', 'active', 'not-a-real-hash')
        RETURNING id::text AS id`;
      await block(tx, { image: approved }, 'approved', undefined, admin!.id);
      await block(tx, { image: scheduled }, 'scheduled', undefined, admin!.id);
      // A story scheduled to go live, with no live snapshot: its image and photos are in use
      // (review of #1045: the stories working-row clause).
      const [storyImage, storyPhoto] = [await item(tx), await item(tx)];
      await tx`
        INSERT INTO stories (slug, locale, title, body_md, status, image_id, photo_ids, consent_scopes,
                             approved_by, publish_at)
        VALUES (${`p1070-story-${run}`}, 'en', 'Synthetic', 'Body', 'scheduled', ${storyImage}::uuid,
                ${`{${storyPhoto}}`}::uuid[], '{text,photos}', ${admin!.id}::uuid,
                now() + interval '1 day')`;
      await tx`
        INSERT INTO investor_documents (title, kind, file_id, status, published_at, slug)
        VALUES ('Synthetic', 'update', ${investor}::uuid, 'published', now(), ${`p1070-${run}`})`;
      await tx`
        INSERT INTO journal_authors (name, photo_id, consent_ref)
        VALUES ('Synthetic Author', ${author}::uuid, 'consent-synthetic')`;
      return {
        workingRow: await uses(tx, workingRow),
        snapshot: await uses(tx, snapshot),
        draftOnly: await uses(tx, draftOnly),
        unused: await uses(tx, unused),
        investor: await uses(tx, investor),
        author: await uses(tx, author),
        approved: await uses(tx, approved),
        scheduled: await uses(tx, scheduled),
        storyImage: await uses(tx, storyImage),
        storyPhoto: await uses(tx, storyPhoto),
      };
    });
    expect(seen).toEqual({
      workingRow: true,
      snapshot: true,
      draftOnly: false,
      unused: false,
      investor: true,
      author: true,
      approved: true,
      scheduled: true,
      storyImage: true,
      storyPhoto: true,
    });
  });

  test('media_library_live_uses() is a definer with a pinned search_path that only the worker executes', async () => {
    const signature = 'media_library_live_uses(uuid)';
    const [fn] = await owner<{ definer: boolean; config: string[] | null; volatility: string }[]>`
      SELECT prosecdef AS definer, proconfig AS config, provolatile AS volatility FROM pg_proc
       WHERE oid = ${signature}::regprocedure`;
    expect(fn).toEqual({ definer: true, config: ['search_path=public, pg_temp'], volatility: 's' });
    const roles = ['app_worker', 'app_api', 'app_admin_api', 'app_readonly', 'public'];
    const rows = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, ${signature}, 'EXECUTE') AS ok
        FROM unnest(${roles}::text[]) AS r`;
    expect(rows.filter((row) => row.ok).map((row) => row.role)).toEqual(['app_worker']);
  });

  test('idx_media_lib_archived: archived_at, archived items only', async () => {
    const [row] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes
       WHERE schemaname = current_schema() AND indexname = 'idx_media_lib_archived'`;
    expect(row?.def).toBe(
      'CREATE INDEX idx_media_lib_archived ON public.media_library USING btree (archived_at) WHERE (archived_at IS NOT NULL)',
    );
  });

  test('a second run changes nothing: no key row is rewritten, the function keeps its grant', async () => {
    const before = [
      ...(await owner`SELECT * FROM remote_config WHERE key IN ${owner(KEYS)} ORDER BY key`),
    ];
    const again = await rolledBack(async (tx) => {
      await tx.unsafe(MIGRATION);
      return {
        keys: [...(await tx`SELECT * FROM remote_config WHERE key IN ${tx(KEYS)} ORDER BY key`)],
        worker: (
          await tx<{ ok: boolean }[]>`
            SELECT has_function_privilege('app_worker', 'media_library_live_uses(uuid)', 'EXECUTE') AS ok`
        )[0]!.ok,
      };
    });
    expect(before).toHaveLength(2);
    expect(again).toEqual({ keys: before, worker: true });
  });
});
