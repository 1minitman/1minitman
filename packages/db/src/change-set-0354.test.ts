import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0354_cms_delete_safe_authorship.sql (P-1315, TRX-1089, GAP-MOD15-17): the 15
// keys on MOD-15's tables that a CHECK makes non-null are RESTRICT. An admin who approved or
// reviewed content cannot be deleted, and the item keeps its admin; a city a waitlist entry chose
// cannot be deleted; an admin or a city with none of these can still be deleted. Every case runs
// as the owner in a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

/** Table, column and referenced table of each key 0354 changes. */
const KEYS: [string, string, string][] = [
  ['careers_jobs', 'approved_by', 'admin_users'],
  ['faqs', 'approved_by', 'admin_users'],
  ['faqs', 'native_reviewed_by', 'admin_users'],
  ['investor_documents', 'approved_by', 'admin_users'],
  ['journal_articles', 'approved_by', 'admin_users'],
  ['journal_articles', 'native_reviewed_by', 'admin_users'],
  ['journal_articles', 'reviewer_id', 'admin_users'],
  ['press_items', 'approved_by', 'admin_users'],
  ['site_blocks', 'approved_by', 'admin_users'],
  ['site_blocks', 'native_reviewed_by', 'admin_users'],
  ['site_pages', 'approved_by', 'admin_users'],
  ['site_pages', 'native_reviewed_by', 'admin_users'],
  ['stories', 'approved_by', 'admin_users'],
  ['stories', 'native_reviewed_by', 'admin_users'],
  ['waitlist_entries', 'city_id', 'cities'],
];

class Rollback extends Error {}

const rolledBack = async (fn: (tx: postgres.TransactionSql) => Promise<void>) => {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
};

const sqlState = async (run: () => PromiseLike<unknown>) => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const admin = async (tx: postgres.TransactionSql) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0354-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  return row!.id;
};

const faq = async (tx: postgres.TransactionSql, extra: Record<string, unknown>) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO faqs ${tx({ question: 'Synthetic question?', answer_md: 'Answer', ...extra })}
    RETURNING id::text`;
  return row!.id;
};

const city = async (tx: postgres.TransactionSql) => {
  const [country] = await tx<{ iso2: string }[]>`SELECT iso2 FROM countries ORDER BY iso2 LIMIT 1`;
  const name = `Synthetic 0354 ${crypto.randomUUID().slice(0, 8)}`;
  const [row] = await tx<{ id: number }[]>`
    INSERT INTO cities (country, name, ascii_name, centroid, timezone)
    VALUES (${country!.iso2}, ${name}, ${name}, ST_SetSRID(ST_MakePoint(0, 0), 4326)::geography,
            'UTC')
    RETURNING id`;
  return { id: row!.id, country: country!.iso2 };
};

const deleteAdmin = (tx: postgres.TransactionSql, id: string) =>
  sqlState(() => tx.savepoint((sp) => sp`DELETE FROM admin_users WHERE id = ${id}`));
const deleteCity = (tx: postgres.TransactionSql, id: number) =>
  sqlState(() => tx.savepoint((sp) => sp`DELETE FROM cities WHERE id = ${id}`));

describe.skipIf(!ready)('migration 0354: delete-safe authorship on the content tables', () => {
  test('the 15 keys are ON DELETE RESTRICT, and validated', async () => {
    const rows = await owner<
      { tbl: string; col: string; ref: string; action: string; valid: boolean }[]
    >`
      SELECT f.conrelid::regclass::text AS tbl, a.attname::text AS col,
             f.confrelid::regclass::text AS ref, f.confdeltype::text AS action,
             f.convalidated AS valid
        FROM pg_constraint f
        JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = f.conkey[1]
       WHERE f.contype = 'f'
         AND f.conname IN ${owner(KEYS.map(([table, column]) => `${table}_${column}_fkey`))}
       ORDER BY 1, 2`;
    expect(rows.map((row) => [row.tbl, row.col, row.ref, row.action, row.valid])).toEqual(
      KEYS.map(([table, column, ref]) => [table, column, ref, 'r', true]),
    );
  });

  test('no SET NULL key is left on these tables whose column a CHECK requires', async () => {
    // The P-1315 survey's query: a SET NULL key whose column a CHECK of the same table names.
    // What is left only lets the column be null (a logo, a photo, a parent page), never requires it.
    const rows = await owner<{ key: string }[]>`
      SELECT DISTINCT f.conrelid::regclass::text || '.' || a.attname AS key
        FROM pg_constraint f
        JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = f.conkey[1]
        JOIN pg_constraint c ON c.conrelid = f.conrelid AND c.contype = 'c'
                            AND a.attnum = ANY (c.conkey)
       WHERE f.contype = 'f' AND f.confdeltype = 'n'
         AND f.conrelid::regclass::text IN ${owner([...new Set(KEYS.map(([table]) => table))])}
       ORDER BY 1`;
    expect(rows.map((row) => row.key)).toEqual(['press_items.logo_id', 'site_pages.parent_id']);
  });

  test('an admin who approved content cannot be deleted; the item keeps its approver', async () => {
    await rolledBack(async (tx) => {
      const approver = await admin(tx);
      const id = await faq(tx, { status: 'approved', approved_by: approver });
      expect(await deleteAdmin(tx, approver)).toBe('23503');
      const [row] = await tx<{ approved_by: string }[]>`
        SELECT approved_by::text FROM faqs WHERE id = ${id}`;
      expect(row?.approved_by).toBe(approver);
    });
  });

  test('an admin who natively reviewed content cannot be deleted', async () => {
    await rolledBack(async (tx) => {
      const reviewer = await admin(tx);
      await faq(tx, { native_reviewed_by: reviewer, native_reviewed_at: new Date().toISOString() });
      expect(await deleteAdmin(tx, reviewer)).toBe('23503');
    });
  });

  test('a city a waitlist entry chose cannot be deleted; the entry keeps its city', async () => {
    await rolledBack(async (tx) => {
      const chosen = await city(tx);
      const [entry] = await tx<{ id: string }[]>`
        INSERT INTO waitlist_entries (channel, identifier_hash, country, consented_at, city_id)
        VALUES ('email', ${Buffer.alloc(32, 7)}, ${chosen.country}, now(), ${chosen.id})
        RETURNING id::text`;
      expect(await deleteCity(tx, chosen.id)).toBe('23503');
      const [row] = await tx<{ city_id: number }[]>`
        SELECT city_id FROM waitlist_entries WHERE id = ${entry!.id}`;
      expect(row?.city_id).toBe(chosen.id);
    });
  });

  test('positive control: an idle admin and an unused city are deleted; a draft by nobody stays', async () => {
    await rolledBack(async (tx) => {
      const idle = await admin(tx);
      const unused = await city(tx);
      const draft = await faq(tx, {});
      expect(await deleteAdmin(tx, idle)).toBe('ok');
      expect(await deleteCity(tx, unused.id)).toBe('ok');
      const [row] = await tx<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM faqs WHERE id = ${draft}`;
      expect(row?.n).toBe(1);
    });
  });
});
