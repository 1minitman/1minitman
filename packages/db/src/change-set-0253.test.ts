import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0253_content_export_preview.sql (P-0856, TRX-630; TRX-021, TRX-023) on a real
// database: content_live_export() gives the member API each live item's published snapshot (never
// a draft, never an investor document or a withdrawn story) with public keys only, and
// content_preview() a draft for a checked preview link with the same keys. The key lists are
// pinned here. Every write runs as the migration role in a transaction that is rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);

type Tx = postgres.TransactionSql;
class Rollback extends Error {}

/** Runs `body` as the migration role and rolls back; answers what it returned. */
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

/** Runs `query` as the member API (app_api); answers its rows or the SQLSTATE of the refusal. */
const asApi = async <T>(tx: Tx, query: (tx: Tx) => Promise<T>): Promise<T | string> => {
  await tx.unsafe('SAVEPOINT s');
  await tx.unsafe('SET LOCAL ROLE app_api');
  try {
    const out = await query(tx);
    await tx.unsafe('RESET ROLE');
    return out;
  } catch (error) {
    await tx.unsafe('ROLLBACK TO SAVEPOINT s');
    await tx.unsafe('RESET ROLE');
    return (error as { code?: string }).code ?? 'error';
  }
};

const admins = async (tx: Tx) => {
  const rows = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
    VALUES (${`p0856-editor-${run}@1minit.com`}, 'Synthetic Editor', 'Editor', 'active', 'synthetic-not-a-hash'),
           (${`p0856-approver-${run}@1minit.com`}, 'Synthetic Approver', 'Approver', 'active', 'synthetic-not-a-hash')
    RETURNING id`;
  return { editor: rows[0]!.id, approver: rows[1]!.id };
};
type People = Awaited<ReturnType<typeof admins>>;

/** Moves a draft row of `table` through review and approval to published. */
const publish = async (tx: Tx, table: string, id: string, people: People) => {
  await tx`UPDATE ${tx(table)} SET status = 'in_review', updated_by = ${people.editor}, review_comment = 'internal note' WHERE id = ${id}`;
  await tx`UPDATE ${tx(table)} SET status = 'approved', approved_by = ${people.approver} WHERE id = ${id}`;
  await tx`UPDATE ${tx(table)} SET status = 'published', published_by = ${people.approver} WHERE id = ${id}`;
};

const page = async (tx: Tx, slug: string, title: string, locale = 'en') => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO site_pages (slug, locale, template, title)
    VALUES (${`/p0856-${slug}-${run}`}, ${locale}, 'about', ${title}) RETURNING id`;
  return row!.id;
};

interface ExportRow {
  entity_type: string;
  entity_id: string;
  revision: number | null;
  data: Record<string, unknown>;
}
const exportOf = (tx: Tx, locale: string) =>
  asApi(tx, (t) => t<ExportRow[]>`SELECT * FROM content_live_export(${locale})`);
const previewOf = (tx: Tx, type: string, id: string, locale: string) =>
  asApi(tx, async (t) => {
    const [row] = await t<{ p: Record<string, unknown> | null }[]>`
      SELECT content_preview(${type}, ${id}::uuid, ${locale}) AS p`;
    return row!.p;
  });
const rows = (out: ExportRow[] | string): ExportRow[] => {
  if (typeof out === 'string') throw new Error(`refused: ${out}`);
  return out;
};

/** The pinned public keys of each entity (TRX-630). A change here is a migration change. */
const PINNED: Record<string, string[]> = {
  site_pages: [
    'id',
    'slug',
    'locale',
    'page_type',
    'template',
    'parent_id',
    'nav_visibility',
    'title',
    'seo_title',
    'seo_description',
    'og_image_id',
    'canonical_override',
    'noindex',
    'breadcrumb_label',
    'legal_kind',
    'campaign_code',
    'ref_code',
    'default_store_behaviour',
    'expires_at',
    'translation_group_id',
    'fallback_to_en',
    'version',
    'published_at',
  ],
  site_page_sections: [
    'id',
    'position',
    'block_id',
    'inline_content',
    'is_visible',
    'surface',
    'anchor_id',
    'visible_locales',
    'visible_from',
    'visible_until',
  ],
  site_blocks: [
    'id',
    'key',
    'locale',
    'reusable',
    'kind',
    'content',
    'translation_group_id',
    'fallback_to_en',
    'version',
    'published_at',
  ],
  stories: [
    'id',
    'slug',
    'locale',
    'title',
    'body_md',
    'image_id',
    'couple_display_names',
    'city',
    'met_year',
    'pull_quote',
    'photo_ids',
    'tags',
    'seo',
    'translation_group_id',
    'fallback_to_en',
    'version',
    'published_at',
  ],
  careers_jobs: [
    'id',
    'slug',
    'title',
    'team',
    'location',
    'employment_type',
    'remote_policy',
    'description_md',
    'summary',
    'responsibilities',
    'requirements',
    'nice_to_have',
    'benefits',
    'hiring_process',
    'salary_min',
    'salary_max',
    'salary_currency',
    'salary_period',
    'city',
    'country',
    'applicant_countries',
    'apply_method',
    'external_url',
    'closes_at',
    'seo',
    'version',
    'published_at',
  ],
  press_items: [
    'id',
    'slug',
    'kind',
    'title',
    'outlet',
    'url',
    'summary',
    'body_md',
    'file_id',
    'logo_id',
    'attachment_ids',
    'published_on',
    'seo',
    'version',
    'published_at',
  ],
  help_articles: [
    'id',
    'category_id',
    'slug',
    'locale',
    'title',
    'summary',
    'steps',
    'body_md',
    'cta_label_key',
    'cta_deep_link',
    'is_popular',
    'related_ids',
    'applies_to_plans',
    'platforms',
    'last_reviewed_at',
    'translation_group_id',
    'fallback_to_en',
    'version',
    'published_at',
  ],
  legal_documents: [
    'id',
    'kind',
    'version',
    'locale',
    'title',
    'short_version_md',
    'body_md',
    'is_material_change',
    'effective_at',
    'change_summary',
    'translation_group_id',
    'fallback_to_en',
    'published_at',
  ],
  faqs: [
    'id',
    'question',
    'answer_md',
    'locale',
    'topics',
    'sort',
    'translation_group_id',
    'fallback_to_en',
    'version',
    'published_at',
  ],
  journal_articles: [
    'id',
    'slug',
    'locale',
    'title',
    'excerpt',
    'category_id',
    'tags',
    'author_id',
    'hero_image_id',
    'body',
    'reading_time_min',
    'related_ids',
    'seo',
    'medical_or_legal_review',
    'is_featured',
    'translation_group_id',
    'fallback_to_en',
    'version',
    'published_at',
  ],
  site_settings: ['key', 'value', 'version'],
  redirects: ['from_path', 'to_target', 'code', 'locale', 'expires_at'],
  countries: [
    'iso2',
    'name_key',
    'dial_code',
    'emergency_number',
    'emergency_number_verified',
    'is_launch_market',
    'allows_international',
    'default_locale',
    'timezone_default',
    'default_market_status',
  ],
  journal_categories: ['id', 'slug', 'name_key', 'sort'],
  journal_authors: ['id', 'name', 'role_key', 'photo_id'],
  help_categories: ['id', 'key', 'title_key', 'icon', 'deep_link', 'sort'],
  media_library: [
    'id',
    'storage_key',
    'kind',
    'mime_type',
    'bytes',
    'width',
    'height',
    'alt_text_key',
    'decorative',
    'caption_key',
    'credit',
    'source_url',
    'licence',
    'licence_url',
    'focal_point',
    'dark_variant_id',
    'renditions',
    'version',
  ],
};
/** Keys that name a person, a review, a consent, a contact or a counter: never public. */
const NEVER =
  /(_by$|^reviewer_id$|email|consent|review_comment|licence_ref|model_release|hits|helpful|view_count|search_tsv|uploaded|internal|sha256|storage_class|logo_permission|link_status|link_checked|withdrawn|approval_id)/;

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0253 · content export and preview (P-0856)', () => {
  test('TRX-630: the public key lists are pinned, name real columns, and carry nothing private', async () => {
    const lists = await rolledBack(async (tx) => {
      const out: Record<string, string[]> = {};
      for (const entity of Object.keys(PINNED)) {
        const [row] = await tx<{ keys: string[] }[]>`SELECT content_public_keys(${entity}) AS keys`;
        out[entity] = row!.keys;
      }
      const [none] = await tx<{ keys: string[] | null }[]>`
        SELECT content_public_keys('investor_documents') AS keys`;
      const cols = await tx<{ table_name: string; column_name: string }[]>`
        SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name IN ${tx(Object.keys(PINNED))}`;
      const [tables] = await tx<{ t: string[] }[]>`SELECT content_export_tables() AS t`;
      return { out, none: none!.keys, cols: [...cols], tables: tables!.t };
    });
    expect(lists.out).toEqual(PINNED);
    expect(lists.none).toBeNull();
    expect(lists.tables).toEqual([
      'site_pages',
      'site_blocks',
      'stories',
      'careers_jobs',
      'press_items',
      'help_articles',
      'legal_documents',
      'faqs',
      'journal_articles',
    ]);
    for (const [entity, keys] of Object.entries(PINNED)) {
      const real = new Set(
        lists.cols.filter((c) => c.table_name === entity).map((c) => c.column_name),
      );
      const derived = entity === 'countries' ? ['emergency_number_verified'] : [];
      expect({ entity, missing: keys.filter((k) => !real.has(k) && !derived.includes(k)) }).toEqual(
        { entity, missing: [] },
      );
      expect({ entity, private: keys.filter((k) => NEVER.test(k)) }).toEqual({
        entity,
        private: [],
      });
    }
  });

  test('only live snapshots are exported: a draft is not, an edited page keeps its published text, an archived page is gone, another locale is apart', async () => {
    const seen = await rolledBack(async (tx) => {
      const people = await admins(tx);
      const live = await page(tx, 'live', 'Live title');
      await tx`
        INSERT INTO site_page_sections (page_id, position, inline_content)
        VALUES (${live}, 0, '{"kind": "page_header"}'::jsonb)`;
      await publish(tx, 'site_pages', live, people);
      const edited = await page(tx, 'edited', 'Published text');
      await publish(tx, 'site_pages', edited, people);
      // B2: an edit of a published page starts a new draft; the page stays live at its snapshot.
      await tx`UPDATE site_pages SET status = 'draft', title = 'Draft text' WHERE id = ${edited}`;
      const draft = await page(tx, 'draft', 'Never published');
      const gone = await page(tx, 'gone', 'Taken down');
      await publish(tx, 'site_pages', gone, people);
      await tx`UPDATE site_pages SET status = 'archived', archived_at = now() WHERE id = ${gone}`;
      const french = await page(tx, 'fr', 'Page française', 'fr');
      // pcm and fr need a native-speaker review before they publish (A28).
      await tx`
        UPDATE site_pages SET native_reviewed_by = ${people.approver}, native_reviewed_at = now()
         WHERE id = ${french}`;
      await publish(tx, 'site_pages', french, people);
      const en = rows(await exportOf(tx, 'en'));
      const fr = rows(await exportOf(tx, 'fr'));
      return { live, edited, draft, gone, french, en, fr };
    });
    const pages = (out: ExportRow[]) =>
      new Map(out.filter((r) => r.entity_type === 'site_pages').map((r) => [r.entity_id, r]));
    const en = pages(seen.en);
    expect(en.get(seen.live)?.data).toMatchObject({ title: 'Live title', locale: 'en' });
    expect(Object.keys(en.get(seen.live)!.data).sort()).toEqual(
      [...PINNED.site_pages!, 'sections'].sort(),
    );
    const sections = en.get(seen.live)!.data.sections as Record<string, unknown>[];
    expect(sections).toHaveLength(1);
    expect(Object.keys(sections[0]!).sort()).toEqual([...PINNED.site_page_sections!].sort());
    expect(en.get(seen.edited)?.data.title).toBe('Published text');
    expect(en.has(seen.draft)).toBe(false);
    expect(en.has(seen.gone)).toBe(false);
    expect(en.has(seen.french)).toBe(false);
    expect(pages(seen.fr).get(seen.french)?.data.title).toBe('Page française');
    expect(pages(seen.fr).has(seen.live)).toBe(false);
    // No exported value names an approver, a reviewer's note or an editor.
    const text = JSON.stringify(seen.en);
    expect(text).not.toContain('internal note');
    expect(text).not.toContain('approved_by');
  });

  test('investor documents and withdrawn stories are never exported; press link checks stay inside; jobs carry no e-mail', async () => {
    const seen = await rolledBack(async (tx) => {
      const people = await admins(tx);
      const [investor] = await tx<{ id: string }[]>`
        INSERT INTO investor_documents (slug, title, kind)
        VALUES (${`p0856-investor-${run}`}, 'Synthetic update', 'update') RETURNING id`;
      await publish(tx, 'investor_documents', investor!.id, people);
      const [press] = await tx<{ id: string }[]>`
        INSERT INTO press_items (slug, kind, title, logo_permission, link_status)
        VALUES (${`p0856-press-${run}`}, 'release', 'Synthetic release', false, 200) RETURNING id`;
      await publish(tx, 'press_items', press!.id, people);
      const [job] = await tx<{ id: string }[]>`
        INSERT INTO careers_jobs (slug, title, team, location, employment_type, description_md, closes_at,
                                  hiring_manager_email, apply_email)
        VALUES (${`p0856-job-${run}`}, 'Synthetic role', 'Ops', 'Lagos', 'full_time', 'Body',
                now() + interval '30 days', 'manager@example.com', 'jobs@example.com')
        RETURNING id`;
      await publish(tx, 'careers_jobs', job!.id, people);
      const [story] = await tx<{ id: string }[]>`
        INSERT INTO stories (slug, locale, title, body_md, consent_ref, both_consented_at)
        VALUES (${`p0856-story-${run}`}, 'en', 'Synthetic story', 'Body', 'consent-ref-synthetic', now())
        RETURNING id`;
      await publish(tx, 'stories', story!.id, people);
      const before = rows(await exportOf(tx, 'en'));
      // A story being edited stays live at its snapshot (B2); a withdrawal then must still hide it.
      await tx`UPDATE stories SET status = 'draft', title = 'Edited story' WHERE id = ${story!.id}`;
      const edited = rows(await exportOf(tx, 'en'));
      await tx`UPDATE stories SET consent_status = 'withdrawn', withdrawn_at = now() WHERE id = ${story!.id}`;
      const after = rows(await exportOf(tx, 'en'));
      return {
        investor: investor!.id,
        press: press!.id,
        job: job!.id,
        story: story!.id,
        before,
        edited,
        after,
      };
    });
    const find = (out: ExportRow[], type: string, id: string) =>
      out.find((r) => r.entity_type === type && r.entity_id === id);
    expect(
      seen.before.some(
        (r) => r.entity_type === 'investor_documents' || r.entity_id === seen.investor,
      ),
    ).toBe(false);
    expect(find(seen.before, 'press_items', seen.press)?.data).toMatchObject({
      title: 'Synthetic release',
      logo_id: null,
    });
    expect(find(seen.before, 'press_items', seen.press)?.data).not.toHaveProperty(
      'logo_permission',
    );
    expect(find(seen.before, 'press_items', seen.press)?.data).not.toHaveProperty('link_status');
    expect(find(seen.before, 'careers_jobs', seen.job)?.data).toMatchObject({
      title: 'Synthetic role',
    });
    expect(JSON.stringify(seen.before)).not.toContain('@example.com');
    expect(find(seen.before, 'stories', seen.story)?.data).toMatchObject({
      title: 'Synthetic story',
    });
    expect(JSON.stringify(seen.before)).not.toContain('consent-ref-synthetic');
    expect(find(seen.edited, 'stories', seen.story)?.data.title).toBe('Synthetic story');
    expect(find(seen.after, 'stories', seen.story)).toBeUndefined();
  });

  test('media: a ready public item is exported; an internal-only one never is (review of #852)', async () => {
    const seen = await rolledBack(async (tx) => {
      const made: Record<string, string> = {};
      for (const internal of [false, true]) {
        const id = crypto.randomUUID();
        await tx`
          INSERT INTO media_library (id, storage_key, kind, mime_type, bytes, alt_text_key, licence,
                                     licence_ref, status, internal_only)
          VALUES (${id}::uuid, ${`cms/${id}/f.pdf`}, 'document', 'application/pdf', 1, 'alt.x',
                  'owned', 'LOG-1', 'ready', ${internal})`;
        made[internal ? 'internal' : 'public'] = id;
      }
      const ids = new Set(
        rows(await exportOf(tx, 'en'))
          .filter((r) => r.entity_type === 'media_library')
          .map((r) => r.entity_id),
      );
      return { public: ids.has(made.public!), internal: ids.has(made.internal!) };
    });
    expect(seen).toEqual({ public: true, internal: false });
  });

  test('preview: a story whose consent was withdrawn is null; one still consented is shown (review of #852)', async () => {
    const seen = await rolledBack(async (tx) => {
      const story = async (withdrawn: boolean) => {
        const [row] = await tx<{ id: string }[]>`
          INSERT INTO stories (slug, locale, title, body_md, consent_status, withdrawn_at)
          VALUES (${`p0856-pv-${withdrawn ? 'w' : 'a'}-${run}`}, 'en', 'Synthetic story', 'Body',
                  ${withdrawn ? 'withdrawn' : 'active'},
                  ${withdrawn ? new Date().toISOString() : null}::timestamptz)
          RETURNING id::text AS id`;
        return row!.id;
      };
      return {
        withdrawn: await previewOf(tx, 'stories', await story(true), 'en'),
        active: await previewOf(tx, 'stories', await story(false), 'en'),
      };
    });
    expect(seen.withdrawn).toBeNull();
    expect(seen.active).toMatchObject({
      entity_type: 'stories',
      data: { title: 'Synthetic story' },
    });
  });

  test('an unknown locale is refused (22023)', async () => {
    const out = await rolledBack((tx) => exportOf(tx, 'de'));
    expect(out).toBe('22023');
  });

  test('preview: a draft page with its current sections and blocks; null for an archived item, another locale, an investor document or an unknown id', async () => {
    const seen = await rolledBack(async (tx) => {
      const people = await admins(tx);
      const draft = await page(tx, 'preview', 'Draft headline');
      const [block] = await tx<{ id: string }[]>`
        INSERT INTO site_blocks (key, locale, kind, content)
        VALUES (${`p0856_${run}`}, 'en', 'rich_text', '{}'::jsonb) RETURNING id`;
      await tx`
        INSERT INTO site_page_sections (page_id, position, block_id)
        VALUES (${draft}, 0, ${block!.id})`;
      const gone = await page(tx, 'preview-gone', 'Archived');
      await tx`UPDATE site_pages SET status = 'archived', archived_at = now() WHERE id = ${gone}`;
      const [investor] = await tx<{ id: string }[]>`
        INSERT INTO investor_documents (title, kind) VALUES ('Synthetic deck', 'deck') RETURNING id`;
      void people;
      return {
        block: block!.id,
        page: await previewOf(tx, 'site_pages', draft, 'en'),
        otherLocale: await previewOf(tx, 'site_pages', draft, 'fr'),
        archived: await previewOf(tx, 'site_pages', gone, 'en'),
        investor: await previewOf(tx, 'investor_documents', investor!.id, 'en'),
        unknown: await previewOf(tx, 'site_pages', crypto.randomUUID(), 'en'),
        badType: await previewOf(tx, 'admin_users', crypto.randomUUID(), 'en'),
      };
    });
    const preview = seen.page as {
      entity_type: string;
      status: string;
      data: Record<string, unknown>;
    };
    expect(preview).toMatchObject({
      entity_type: 'site_pages',
      status: 'draft',
      data: { title: 'Draft headline' },
    });
    expect(Object.keys(preview.data).sort()).toEqual(
      [...PINNED.site_pages!, 'sections', 'blocks'].sort(),
    );
    expect((preview.data.sections as { block_id: string }[]).map((s) => s.block_id)).toEqual([
      seen.block,
    ]);
    expect((preview.data.blocks as { id: string }[]).map((b) => b.id)).toEqual([seen.block]);
    expect(seen.otherLocale).toBeNull();
    expect(seen.archived).toBeNull();
    expect(seen.investor).toBeNull();
    expect(seen.unknown).toBeNull();
    expect(seen.badType).toBeNull();
  });

  test('the member API reads only through the two functions; nobody else may execute them', async () => {
    const out = await rolledBack(async (tx) => ({
      table: await asApi(tx, (t) => t`SELECT id FROM site_pages LIMIT 1`),
      helper: await asApi(tx, (t) => t`SELECT content_public_row('site_pages', '{}'::jsonb)`),
    }));
    expect(out).toEqual({ table: '42501', helper: '42501' });
    const [grants] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('app_api', 'content_live_export(text)', 'EXECUTE') AS export_api,
             has_function_privilege('app_api', 'content_preview(text, uuid, text)', 'EXECUTE') AS preview_api,
             has_function_privilege('app_admin_api', 'content_live_export(text)', 'EXECUTE') AS export_admin,
             has_function_privilege('app_worker', 'content_preview(text, uuid, text)', 'EXECUTE') AS preview_worker,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname IN ('content_live_export', 'content_preview', 'content_public_row',
                                          'content_public_keys', 'content_export_tables')
                        AND x.grantee = 0) AS public,
             (SELECT bool_and(p.prosecdef) FROM pg_proc p
               WHERE p.proname IN ('content_live_export', 'content_preview')) AS definer`;
    expect({ ...grants }).toEqual({
      export_api: true,
      preview_api: true,
      export_admin: false,
      preview_worker: false,
      public: false,
      definer: true,
    });
  });
});
