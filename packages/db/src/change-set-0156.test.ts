import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0156_cms_publish_needs_slug.sql (P-0557, TRX-342, GAP-MOD15-19) on a real
// database: a press release and a public investor update publish only with a slug; coverage, kit,
// gated and on-request rows publish without one; both CHECKs are validated. Every write runs as the
// migration role in a transaction that is rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);

class Rollback extends Error {}

/** Inserts a draft row and walks it to published; answers 'ok' or the SQLSTATE of the refusal. */
const publishes = async (table: string, values: Record<string, string | null>) => {
  try {
    await owner.begin(async (tx) => {
      const [editor, approver] = await tx<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        VALUES (${`mod15-0156-e-${run}@1minit.com`}, 'Synthetic Editor', 'Editor', 'active', 'synthetic-not-a-hash'),
               (${`mod15-0156-a-${run}@1minit.com`}, 'Synthetic Approver', 'Approver', 'active', 'synthetic-not-a-hash')
        RETURNING id`;
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO ${tx(table)} ${tx({ title: 'Synthetic', ...values })} RETURNING id`;
      await tx`UPDATE ${tx(table)} SET status = 'in_review', updated_by = ${editor!.id} WHERE id = ${row!.id}`;
      await tx`UPDATE ${tx(table)} SET status = 'approved', approved_by = ${approver!.id} WHERE id = ${row!.id}`;
      await tx`UPDATE ${tx(table)} SET status = 'published', published_by = ${approver!.id} WHERE id = ${row!.id}`;
      throw new Rollback();
    });
  } catch (error) {
    if (error instanceof Rollback) return 'ok';
    return (error as { code?: string }).code ?? 'error';
  }
  return 'ok';
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)(
  'migration 0156: a routed press release or investor update needs a slug',
  () => {
    test('a press release publishes only with a slug; coverage and kit rows without one', async () => {
      expect(await publishes('press_items', { kind: 'release', slug: null })).toBe('23514');
      expect(await publishes('press_items', { kind: 'release', slug: `rel-${run}` })).toBe('ok');
      expect(
        await publishes('press_items', {
          kind: 'coverage',
          url: 'https://example.com/a',
          slug: null,
        }),
      ).toBe('ok');
      expect(await publishes('press_items', { kind: 'kit', slug: null })).toBe('ok');
    });

    test('a public investor update publishes only with a slug; gated and on-request rows without', async () => {
      expect(
        await publishes('investor_documents', { kind: 'update', visibility: 'public', slug: null }),
      ).toBe('23514');
      expect(
        await publishes('investor_documents', {
          kind: 'update',
          visibility: 'public',
          slug: `upd-${run}`,
        }),
      ).toBe('ok');
      expect(
        await publishes('investor_documents', { kind: 'update', visibility: 'gated', slug: null }),
      ).toBe('ok');
      expect(
        await publishes('investor_documents', { kind: 'deck', visibility: 'public', slug: null }),
      ).toBe('ok');
    });

    test('a draft release and a draft public update need no slug yet', async () => {
      for (const [table, values] of [
        ['press_items', { kind: 'release' }],
        ['investor_documents', { kind: 'update', visibility: 'public' }],
      ] as const) {
        const result = await owner
          .begin(async (tx) => {
            await tx`INSERT INTO ${tx(table)} ${tx({ title: 'Synthetic', slug: null, ...values })}`;
            throw new Rollback();
          })
          .then(
            () => 'ok',
            (error: unknown) =>
              error instanceof Rollback ? 'ok' : ((error as { code?: string }).code ?? 'error'),
          );
        expect({ table, result }).toEqual({ table, result: 'ok' });
      }
    });

    test('both CHECKs are validated', async () => {
      const rows = await owner<{ name: string; validated: boolean }[]>`
      SELECT conname AS name, convalidated AS validated FROM pg_constraint
       WHERE conname IN ('ck_press_items_published_slug', 'ck_investor_documents_published_slug')
       ORDER BY 1`;
      expect([...rows]).toEqual([
        { name: 'ck_investor_documents_published_slug', validated: true },
        { name: 'ck_press_items_published_slug', validated: true },
      ]);
    });
  },
);
