import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0152_cms_schema_gaps.sql (MOD-15-DB-01, P-0553, TRX-338) on a real database:
// a published page's snapshot holds its sections (TRX-023), the block kinds (TRX-088), the press
// and investor slugs with their redirects and the SEO columns (TRX-088), the job rows (TRX-058)
// and the two CMS keys (TRX-052). Every write runs as the migration role in a transaction that is
// rolled back, so nothing is left behind.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);

class Rollback extends Error {}

/** Runs `body` as the migration role and rolls back; answers what it returned. */
const rolledBack = async <T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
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

/** Runs `body` and rolls back; answers 'ok' or the SQLSTATE of the refusal. */
const attempt = async (body: (tx: postgres.TransactionSql) => Promise<unknown>) => {
  try {
    await rolledBack(body);
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? 'error';
  }
};

/** Two synthetic admins: an editor and an approver (the two-person rule). */
const admins = async (tx: postgres.TransactionSql) => {
  const rows = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
    VALUES (${`mod15-editor-${run}@1minit.com`}, 'Synthetic Editor', 'Editor', 'active', 'synthetic-not-a-hash'),
           (${`mod15-approver-${run}@1minit.com`}, 'Synthetic Approver', 'Approver', 'active', 'synthetic-not-a-hash')
    RETURNING id`;
  return { editor: rows[0]!.id, approver: rows[1]!.id };
};

/** Moves a draft row of `table` through review and approval to published. */
const publish = async (
  tx: postgres.TransactionSql,
  table: string,
  id: string,
  people: { editor: string; approver: string },
) => {
  await tx`UPDATE ${tx(table)} SET status = 'in_review', updated_by = ${people.editor} WHERE id = ${id}`;
  await tx`UPDATE ${tx(table)} SET status = 'approved', approved_by = ${people.approver} WHERE id = ${id}`;
  await tx`UPDATE ${tx(table)} SET status = 'published', published_by = ${people.approver} WHERE id = ${id}`;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0152: CMS schema gaps', () => {
  test('a published page snapshot holds its sections in position order (TRX-023)', async () => {
    const snapshot = await rolledBack(async (tx) => {
      const people = await admins(tx);
      const [block] = await tx<{ id: string }[]>`
        INSERT INTO site_blocks (key, locale, kind, content)
        VALUES (${`mod15_${run}`}, 'en', 'rich_text', '{}'::jsonb) RETURNING id`;
      const [page] = await tx<{ id: string }[]>`
        INSERT INTO site_pages (slug, locale, template, title)
        VALUES (${`/mod15-${run}`}, 'en', 'about', 'Synthetic') RETURNING id`;
      await tx`
        INSERT INTO site_page_sections (page_id, position, block_id, inline_content)
        VALUES (${page!.id}, 1, ${block!.id}, NULL),
               (${page!.id}, 0, NULL, '{"kind": "page_header"}'::jsonb)`;
      await publish(tx, 'site_pages', page!.id, people);
      const [revision] = await tx<{ data: { id: string; sections: unknown[] } }[]>`
        SELECT data FROM content_revisions
         WHERE entity_type = 'site_pages' AND entity_id = ${page!.id} AND kind = 'publish'`;
      return { page: page!.id, block: block!.id, data: revision!.data };
    });
    expect(snapshot.data.id).toBe(snapshot.page);
    expect(snapshot.data.sections).toMatchObject([
      { position: 0, block_id: null, inline_content: { kind: 'page_header' } },
      { position: 1, block_id: snapshot.block, inline_content: null },
    ]);
  });

  test('a page with no sections snapshots an empty list; other tables get no sections key', async () => {
    const data = await rolledBack(async (tx) => {
      const people = await admins(tx);
      const [page] = await tx<{ id: string }[]>`
        INSERT INTO site_pages (slug, locale, template, title)
        VALUES (${`/mod15-empty-${run}`}, 'en', 'generic', 'Empty') RETURNING id`;
      const [faq] = await tx<{ id: string }[]>`
        INSERT INTO faqs (question, answer_md) VALUES ('Synthetic question?', 'Answer') RETURNING id`;
      await publish(tx, 'site_pages', page!.id, people);
      await publish(tx, 'faqs', faq!.id, people);
      const rows = await tx<{ entity_type: string; data: Record<string, unknown> }[]>`
        SELECT entity_type, data FROM content_revisions
         WHERE entity_id IN (${page!.id}, ${faq!.id}) AND kind = 'publish' ORDER BY entity_type`;
      return Object.fromEntries(rows.map((row) => [row.entity_type, row.data]));
    });
    expect(data.site_pages!.sections).toEqual([]);
    expect('sections' in data.faqs!).toBe(false);
  });

  test('family_strip is a block kind; the sections folded or dropped are not (TRX-088)', async () => {
    const insert = (kind: string) =>
      attempt(
        (tx) => tx`
          INSERT INTO site_blocks (key, locale, kind, content)
          VALUES (${`mod15_${kind}_${run}`}, 'en', ${kind}, '{}'::jsonb)`,
      );
    expect(await insert('family_strip')).toBe('ok');
    for (const kind of ['support_resources', 'requirements', 'availability', 'open_app_hint']) {
      expect({ kind, result: await insert(kind) }).toEqual({ kind, result: '23514' });
    }
  });

  test('press items and investor documents take a site slug, once each (TRX-088)', async () => {
    for (const table of ['press_items', 'investor_documents']) {
      const kind = table === 'press_items' ? 'release' : 'update';
      const insert = (slug: string) =>
        attempt(
          (tx) => tx`
            INSERT INTO ${tx(table)} (kind, title, slug) VALUES (${kind}, 'Synthetic', ${slug}),
                                                         (${kind}, 'Synthetic', NULL)`,
        );
      expect({ table, result: await insert(`mod15-${run}`) }).toEqual({ table, result: 'ok' });
      for (const bad of ['A-Capital', 'x', 'has space', `${'a'.repeat(81)}`]) {
        expect({ table, bad, result: await insert(bad) }).toEqual({ table, bad, result: '23514' });
      }
      const twice = await attempt(
        (tx) => tx`
          INSERT INTO ${tx(table)} (kind, title, slug)
          VALUES (${kind}, 'One', ${`mod15-${run}`}), (${kind}, 'Two', ${`mod15-${run}`})`,
      );
      expect({ table, twice }).toEqual({ table, twice: '23505' });
    }
  });

  test('a published slug change leaves a 301; a first slug on an older row leaves none', async () => {
    const found = await rolledBack(async (tx) => {
      const people = await admins(tx);
      const out: Record<string, unknown> = {};
      // The bare row is of a kind that may publish without a slug (0156, TRX-342): a kit item,
      // a gated update.
      for (const [table, kind, bareKind, prefix] of [
        ['press_items', 'release', 'kit', '/press/'],
        ['investor_documents', 'update', 'update', '/investors/updates/'],
      ] as const) {
        const [named] = await tx<{ id: string }[]>`
          INSERT INTO ${tx(table)} (kind, title, slug) VALUES (${kind}, 'Named', ${`old-${run}`})
          RETURNING id`;
        const [bare] = await tx<{ id: string }[]>`
          INSERT INTO ${tx(table)} (kind, title) VALUES (${bareKind}, 'Bare') RETURNING id`;
        await publish(tx, table, named!.id, people);
        await publish(tx, table, bare!.id, people);
        await tx`UPDATE ${tx(table)} SET slug = ${`new-${run}`} WHERE id = ${named!.id}`;
        await tx`UPDATE ${tx(table)} SET slug = ${`first-${run}`} WHERE id = ${bare!.id}`;
        out[table] = await tx`
          SELECT from_path, to_target, code, source FROM redirects
           WHERE from_path LIKE ${`${prefix}%${run}`} OR to_target LIKE ${`${prefix}%${run}`}
           ORDER BY from_path`;
      }
      return out;
    });
    expect(found.press_items).toEqual([
      {
        from_path: `/press/old-${run}`,
        to_target: `/press/new-${run}`,
        code: 301,
        source: 'slug_change',
      },
    ]);
    expect(found.investor_documents).toEqual([
      {
        from_path: `/investors/updates/old-${run}`,
        to_target: `/investors/updates/new-${run}`,
        code: 301,
        source: 'slug_change',
      },
    ]);
  });

  test('stories, careers, press and investor rows have seo, an empty object by default', async () => {
    const rows = await owner<{ table: string; default: string; notNull: boolean }[]>`
      SELECT c.relname AS table, pg_get_expr(d.adbin, d.adrelid) AS default, a.attnotnull AS "notNull"
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attname = 'seo' AND a.atttypid = 'jsonb'::regtype
         AND c.relname IN ('stories', 'careers_jobs', 'press_items', 'investor_documents')
       ORDER BY 1`;
    expect([...rows]).toEqual(
      ['careers_jobs', 'investor_documents', 'press_items', 'stories'].map((table) => ({
        table,
        default: "'{}'::jsonb",
        notNull: true,
      })),
    );
  });

  test('the job rows: cms.media.process, site.rebuild and the second waitlist.purge rule (TRX-058)', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT name, schedule, module, run_now_allowed, is_destructive, is_active, cron, description
        FROM worker_jobs WHERE name IN ('cms.media.process', 'site.rebuild', 'waitlist.purge')
       ORDER BY name`;
    expect(rows).toMatchObject([
      {
        name: 'cms.media.process',
        module: 'A29',
        run_now_allowed: false,
        is_destructive: false,
        is_active: true,
        // schedule and cron are owned by change-set-0255.test.ts: migration 0255 (P-0857) runs it every minute.
      },
      {
        name: 'site.rebuild',
        schedule: 'daily and at section windows',
        module: 'A28',
        run_now_allowed: true,
        is_destructive: false,
        is_active: true,
        // cron is owned by change-set-0250.test.ts: migration 0250 (P-0853) gives site.rebuild its cron.
      },
      { name: 'waitlist.purge', is_destructive: true },
    ]);
    expect(String(rows[2]!.description)).toContain('30 days after the launch message');
  });

  test('the CMS keys: preview link 7 days, stat age 90 days, group site, not public (TRX-052)', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, unit, group_key, source_ref FROM remote_config
       WHERE key IN ('cms.preview_link_days', 'cms.stat_max_age_days') ORDER BY key`;
    expect([...rows]).toEqual([
      {
        key: 'cms.preview_link_days',
        value: 7,
        value_type: 'int',
        is_public: false,
        unit: 'days',
        group_key: 'site',
        source_ref: 'A28',
      },
      {
        key: 'cms.stat_max_age_days',
        value: 90,
        value_type: 'int',
        is_public: false,
        unit: 'days',
        group_key: 'site',
        source_ref: 'WEB §6.4',
      },
    ]);
  });
});
