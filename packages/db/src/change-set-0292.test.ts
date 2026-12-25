import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0292_stale_figures_hidden.sql (P-0937, TRX-712): MOD-15 rule 7, "a value older
// than 90 days is hidden at the next build". The build reads content_live_export: a stale or
// undated figure is left out value by value, an emptied proof_stats is dropped, and an emptied
// company_facts is not exported. Each case runs in a transaction that is rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const ROLLBACK = new Error('rollback');
/** Runs `fn` in a transaction that is always rolled back; answers what `fn` answered. */
const scratch = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let result: T | undefined;
  await owner
    .begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      result = await fn(tx);
      throw ROLLBACK;
    })
    .catch((error: unknown) => {
      if (error !== ROLLBACK) throw error;
    });
  return result as T;
};

const day = (offset: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - offset);
  return d.toISOString().slice(0, 10);
};
const stat = (label: string, asOf?: string) => ({
  label,
  value: '1,000',
  source: 'Internal data',
  ...(asOf === undefined ? {} : { as_of: asOf }),
});
const trio = (stats: object[]) => ({
  items: [
    { key: 'real', icon: 'check', title: 'Real', body: 'Real people' },
    { key: 'intentional', icon: 'heart', title: 'Intentional', body: 'Intentional' },
    { key: 'time', icon: 'clock', title: 'Time', body: 'Your time' },
  ],
  proof_stats: stats,
});

/** A live proof_trio block whose snapshot holds `content`; answers its exported data. */
const exportedBlock = (tx: postgres.TransactionSql, content: object) =>
  (async () => {
    const id = randomUUID();
    const revision = randomUUID();
    await tx`
      INSERT INTO content_revisions (id, entity_type, entity_id, version, kind, status, data)
      VALUES (${revision}::uuid, 'site_blocks', ${id}, 1, 'publish', 'published',
              ${JSON.stringify({ id, key: `p0937_${id.slice(0, 8)}`, locale: 'en', kind: 'proof_trio', content })}::text::jsonb)`;
    await tx`
      INSERT INTO site_blocks (id, key, locale, kind, content, status, published_at, live_revision_id)
      VALUES (${id}::uuid, ${`p0937_${id.slice(0, 8)}`}, 'en', 'proof_trio',
              ${JSON.stringify(content)}::text::jsonb, 'published', now(), ${revision}::uuid)`;
    const [row] = await tx<{ data: { content: Record<string, unknown> } }[]>`
      SELECT data FROM content_live_export('en') WHERE entity_type = 'site_blocks' AND entity_id = ${id}`;
    return row!.data.content;
  })();

describe.skipIf(!ready)('0292 · stale figures hidden (P-0937, MOD-15 rule 7)', () => {
  test('rule 7: a proof_trio figure older than 90 days, or with no as_of, is left out of the export; fresh ones stay in order', async () => {
    const content = await scratch((tx) =>
      exportedBlock(
        tx,
        trio([
          stat('fresh', day(10)),
          stat('stale', day(91)),
          stat('undated'),
          stat('edge', day(89)),
          stat('not a date', 'soon'),
        ]),
      ),
    );
    expect((content.proof_stats as { label: string }[]).map((s) => s.label)).toEqual([
      'fresh',
      'edge',
    ]);
    expect((content.items as unknown[]).length).toBe(3);
  });

  test('rule 7: when every figure is stale the proof_stats key is dropped, never exported empty; the block stays', async () => {
    const content = await scratch((tx) =>
      exportedBlock(tx, trio([stat('old', day(200)), stat('undated')])),
    );
    expect('proof_stats' in content).toBe(false);
    expect((content.items as unknown[]).length).toBe(3);
  });

  test("rule 7: a page's inline proof_trio section loses its stale figures in the export", async () => {
    const stats = await scratch(async (tx) => {
      const id = randomUUID();
      const revision = randomUUID();
      const sections = [
        {
          position: 1,
          inline_content: {
            kind: 'proof_trio',
            content: trio([stat('old', day(120)), stat('new', day(1))]),
          },
        },
      ];
      await tx`
        INSERT INTO content_revisions (id, entity_type, entity_id, version, kind, status, data)
        VALUES (${revision}::uuid, 'site_pages', ${id}, 1, 'publish', 'published',
                ${JSON.stringify({ id, slug: '/p0937', locale: 'en', title: 'Synthetic', sections })}::text::jsonb)`;
      await tx`
        INSERT INTO site_pages (id, slug, locale, template, title, status, published_at, live_revision_id)
        VALUES (${id}::uuid, ${`/p0937-${id.slice(0, 8)}`}, 'en', 'generic', 'Synthetic', 'published',
                now(), ${revision}::uuid)`;
      const [row] = await tx<
        {
          data: {
            sections: { inline_content: { content: { proof_stats: { label: string }[] } } }[];
          };
        }[]
      >`
        SELECT data FROM content_live_export('en') WHERE entity_type = 'site_pages' AND entity_id = ${id}`;
      return row!.data.sections[0]!.inline_content.content.proof_stats;
    });
    expect(stats.map((s) => s.label)).toEqual(['new']);
  });

  test('rule 7: company_facts keeps only its fresh facts, and is not exported at all once every fact is stale', async () => {
    const fact = (label: string, asOf: string) => ({
      label: { en: label },
      value: '12',
      source: 'Registry',
      as_of: asOf,
      approver: 'Finance',
    });
    const exported = (facts: object[]) =>
      scratch(async (tx) => {
        await tx`
          INSERT INTO site_settings (key, value) VALUES ('company_facts', ${JSON.stringify(facts)}::text::jsonb)
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
        const rows = await tx<{ data: { value: { label: { en: string } }[] } }[]>`
          SELECT data FROM content_live_export('en')
           WHERE entity_type = 'site_settings' AND entity_id = 'company_facts'`;
        return rows.map((row) => row.data.value.map((f) => f.label.en));
      });
    expect(await exported([fact('old', day(100)), fact('new', day(5))])).toEqual([['new']]);
    expect(await exported([fact('old', day(100)), fact('older', day(400))])).toEqual([]);
  });
});
