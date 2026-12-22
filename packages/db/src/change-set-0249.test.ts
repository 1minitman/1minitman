import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0249_cms_collections.sql (P-0854, TRX-628, MOD-15-API-06a) on a real database:
// `cms.press.link_check_max_age_days` is seeded server-only at 7 days within 1 to 30 (rule 16), and
// `journal_authors.updated_at` is stamped on each change, so an author edit has an `If-Match` tag.
// The author row is made and changed in a transaction that is rolled back.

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

describe.skipIf(!ready)('migration 0249: the CMS collections', () => {
  test('cms.press.link_check_max_age_days is seeded server-only: 7 days, bounded 1 to 30, in the cms group', async () => {
    const [row] = await owner<
      {
        value: unknown;
        value_type: string;
        is_public: boolean;
        min_value: string;
        max_value: string;
        unit: string;
        group_key: string;
        permission_key: string;
      }[]
    >`SELECT value, value_type, is_public, min_value::text AS min_value, max_value::text AS max_value,
             unit, group_key, permission_key
        FROM remote_config WHERE key = 'cms.press.link_check_max_age_days'`;
    expect(row).toEqual({
      value: 7,
      value_type: 'int',
      is_public: false,
      min_value: '1',
      max_value: '30',
      unit: 'days',
      group_key: 'cms',
      permission_key: 'config.remote',
    });
  });

  test('journal_authors.updated_at is set on insert and stamped by the trigger on each change', async () => {
    let seen: { inserted: Date; changed: Date } | undefined;
    await owner
      .begin(async (tx) => {
        const [made] = await tx<{ id: string; updated_at: Date }[]>`
          INSERT INTO journal_authors (name) VALUES ('Synthetic Author')
          RETURNING id, updated_at`;
        const [changed] = await tx<{ updated_at: Date }[]>`
          UPDATE journal_authors SET name = 'Synthetic Author Two', updated_at = now() - interval '1 day'
           WHERE id = ${made!.id} RETURNING updated_at`;
        seen = { inserted: made!.updated_at, changed: changed!.updated_at };
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    // The trigger stamps the change with now() (the transaction's time, so the insert's here),
    // whatever the writer set: the tag cannot be written by hand.
    expect(seen!.changed.getTime()).toBe(seen!.inserted.getTime());
    const [trigger] = await owner<{ name: string }[]>`
      SELECT tgname AS name FROM pg_trigger
       WHERE tgrelid = 'journal_authors'::regclass AND tgname = 'trg_journal_authors_upd'`;
    expect(trigger?.name).toBe('trg_journal_authors_upd');
  });
});
