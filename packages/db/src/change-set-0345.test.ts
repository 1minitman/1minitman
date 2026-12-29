import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0345_help_article_audience.sql (P-1201, TRX-975, TRX-108): help_articles.audience
// with its default and named CHECK; cast_help_vote(), content_live_export() and content_preview()
// serve a member article only, by its row and its live snapshot; and that no grant was needed
// (table grants cover the new column). Rows are written in a rolled-back transaction. The member and
// staff help routes are proven through the API (help/help.integration.test.ts,
// help-admin/help-admin.integration.test.ts).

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

/** A published English article of `audience` in the first category; its id. */
const published = async (tx: postgres.TransactionSql, audience: string | null) => {
  const slug = `p1201-${crypto.randomUUID().slice(0, 8)}`;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO help_articles (category_id, slug, locale, title, body_md, status, last_reviewed_at,
                               audience)
    VALUES ((SELECT id FROM help_categories ORDER BY sort, id LIMIT 1), ${slug}, 'en',
            'Synthetic article', 'Synthetic body.', 'published', now(),
            coalesce(${audience}::text, 'member'))
    RETURNING id::text AS id`;
  return row!.id;
};

const visit = new Uint8Array(32).fill(7);
const vote = (tx: postgres.TransactionSql, id: string) =>
  outcome(tx, () => tx`SELECT cast_help_vote(${id}::uuid, true, false, ${visit}::bytea)`);
const exported = async (tx: postgres.TransactionSql, id: string) =>
  (
    await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM content_live_export('en')
       WHERE entity_type = 'help_articles' AND entity_id = ${id}`
  )[0]!.n;
const previewed = async (tx: postgres.TransactionSql, id: string) =>
  (
    await tx<{ found: boolean }[]>`
      SELECT content_preview('help_articles', ${id}::uuid, 'en') IS NOT NULL AS found`
  )[0]!.found;

describe.skipIf(!ready)('0345 · help article audience (P-1201)', () => {
  test('audience: text, not null, default member, and its named CHECK', async () => {
    const [column] = await owner<{ type: string; nullable: string; fallback: string }[]>`
      SELECT data_type AS type, is_nullable AS nullable, column_default AS fallback
        FROM information_schema.columns
       WHERE table_name = 'help_articles' AND column_name = 'audience'`;
    expect({ ...column }).toEqual({ type: 'text', nullable: 'NO', fallback: "'member'::text" });
    const [check] = await owner<{ definition: string }[]>`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = 'help_articles'::regclass AND conname = 'ck_help_articles_audience'`;
    expect(check?.definition).toBe(
      "CHECK ((audience = ANY (ARRAY['member'::text, 'staff'::text])))",
    );
  });

  test('the CHECK refuses any other audience; a new article is a member article', async () => {
    const result = await rolledBack(async (tx) => {
      const member = await published(tx, null);
      const [row] = await tx<{ audience: string }[]>`
        SELECT audience FROM help_articles WHERE id = ${member}::uuid`;
      const other = await outcome(tx, () => published(tx, 'visitor'));
      const staff = await outcome(tx, () => published(tx, 'staff'));
      return { audience: row!.audience, other, staff };
    });
    expect(result).toEqual({ audience: 'member', other: '23514', staff: 'ok' });
  });

  test('a member article takes a vote, is exported and previewed; a staff article none of these', async () => {
    const result = await rolledBack(async (tx) => {
      const member = await published(tx, 'member');
      const staff = await published(tx, 'staff');
      return {
        member: { vote: await vote(tx, member), export: await exported(tx, member) },
        staff: { vote: await vote(tx, staff), export: await exported(tx, staff) },
        preview: { member: await previewed(tx, member), staff: await previewed(tx, staff) },
      };
    });
    expect(result).toEqual({
      member: { vote: 'ok', export: 1 },
      staff: { vote: 'P0002', export: 0 },
      preview: { member: true, staff: false },
    });
  });

  test('a staff article moved to member serves members nothing until it is published again', async () => {
    const result = await rolledBack(async (tx) => {
      const id = await published(tx, 'staff');
      // The row says member, the live snapshot still says staff.
      await tx`UPDATE help_articles SET audience = 'member' WHERE id = ${id}::uuid`;
      const moved = { vote: await vote(tx, id), export: await exported(tx, id) };
      // Published again (a new version writes a new snapshot), the article is a member's.
      await tx`UPDATE help_articles SET version = version + 1 WHERE id = ${id}::uuid`;
      const republished = { vote: await vote(tx, id), export: await exported(tx, id) };
      // And a member article moved to staff leaves the member reads at once.
      await tx`UPDATE help_articles SET audience = 'staff' WHERE id = ${id}::uuid`;
      const toStaff = { vote: await vote(tx, id), export: await exported(tx, id) };
      return { moved, republished, toStaff };
    });
    expect(result).toEqual({
      moved: { vote: 'P0002', export: 0 },
      republished: { vote: 'ok', export: 1 },
      toStaff: { vote: 'P0002', export: 0 },
    });
  });

  test('the three functions stay definers with their pinned search_path, and PUBLIC cannot run them', async () => {
    const rows = await owner<
      { name: string; definer: boolean; config: string[]; public: boolean }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public
        FROM pg_proc p
       WHERE p.proname IN ('cast_help_vote', 'content_live_export', 'content_preview')
         AND p.pronamespace = 'public'::regnamespace
       ORDER BY p.proname`;
    expect(rows.map((r) => ({ ...r }))).toEqual(
      ['cast_help_vote', 'content_live_export', 'content_preview'].map((name) => ({
        name,
        definer: true,
        config: ['search_path=public, pg_temp'],
        public: false,
      })),
    );
  });

  test('no grant change: the table grants cover audience for app_api and app_admin_api', async () => {
    const [row] = await owner<Record<string, boolean>[]>`
      SELECT has_column_privilege('app_api', 'help_articles', 'audience', 'SELECT') AS api_read,
             has_table_privilege('app_api', 'help_articles', 'INSERT') AS api_insert,
             has_column_privilege('app_admin_api', 'help_articles', 'audience', 'SELECT')
               AS admin_read,
             has_column_privilege('app_admin_api', 'help_articles', 'audience', 'INSERT')
               AS admin_insert,
             has_column_privilege('app_admin_api', 'help_articles', 'audience', 'UPDATE')
               AS admin_update,
             has_function_privilege('app_api', 'cast_help_vote(uuid, boolean, boolean, bytea)',
                                    'EXECUTE') AS api_vote,
             has_function_privilege('app_api', 'content_live_export(text)', 'EXECUTE')
               AS api_export,
             has_function_privilege('app_api', 'content_preview(text, uuid, text)', 'EXECUTE')
               AS api_preview`;
    expect({ ...row }).toEqual({
      api_read: true,
      api_insert: false,
      admin_read: true,
      admin_insert: true,
      admin_update: true,
      api_vote: true,
      api_export: true,
      api_preview: true,
    });
  });
});
