import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0377_inbox_broadcast_content.sql (P-1416, TRX-1191; GAP-MOD11-53): an inbox row
// is a template's or a broadcast's, exactly one of them; a broadcast row holds the copy sent
// (`params` title and body); every earlier row is a template's; the member reads its own broadcast
// rows (0080's policy) and cannot write one; the unread count takes both kinds. Every write runs in
// an owner transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

/** The SQLSTATE `body` fails with inside a savepoint, or 'none'. */
const refusal = async (tx: postgres.TransactionSql, body: () => Promise<unknown>) => {
  await tx`SAVEPOINT refusal`;
  try {
    await body();
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT refusal`;
    return (error as { code?: string }).code ?? 'unknown';
  }
  await tx`RELEASE SAVEPOINT refusal`;
  return 'none';
};

/** Runs `body` in an owner transaction that is always rolled back. */
const rolledBack = async (body: (tx: postgres.TransactionSql) => Promise<void>) => {
  try {
    await owner.begin(async (tx) => {
      await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
};

describe.skipIf(!ready)('0377 · inbox_items broadcast content', () => {
  test('the column, the nullable template, the two checks and the index; every earlier row a template’s', async () => {
    const columns = await owner<{ name: string; nullable: string }[]>`
      SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = 'inbox_items' AND column_name IN ('template_code', 'broadcast_id')
       ORDER BY column_name`;
    expect([...columns]).toEqual([
      { name: 'broadcast_id', nullable: 'YES' },
      { name: 'template_code', nullable: 'YES' },
    ]);
    const checks = await owner<{ name: string }[]>`
      SELECT conname AS name FROM pg_constraint
       WHERE conrelid = 'inbox_items'::regclass AND contype = 'c' ORDER BY conname`;
    expect(checks.map((c) => c.name)).toEqual(
      expect.arrayContaining(['ck_inbox_items_broadcast_copy', 'ck_inbox_items_source']),
    );
    const [index] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'idx_inbox_broadcast'`;
    expect(index?.def).toContain('WHERE (broadcast_id IS NOT NULL)');
    const [bad] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM inbox_items
       WHERE (template_code IS NULL) = (broadcast_id IS NULL)`;
    expect(bad!.n).toBe(0);
  });

  test('exactly one source; a broadcast row holds its title and body; the member reads it, never writes one; it counts unread', async () => {
    await rolledBack(async (tx) => {
      const [template] = await tx<{ code: string }[]>`
        SELECT code FROM notification_templates ORDER BY code LIMIT 1`;
      const [member] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, role, status)
        VALUES (${`p1416-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active')
        RETURNING id::text AS id`;
      const [broadcast] = await tx<{ id: string }[]>`
        INSERT INTO broadcast_campaigns (name, category_key, channels, audience, content)
        SELECT 'p1416 test', c.key, '{in_app}', '{}'::jsonb,
               '{"in_app": {"en": {"title": "Hello", "body": "Body"}}}'::jsonb
          FROM notification_categories c ORDER BY c.key LIMIT 1
        RETURNING id::text AS id`;
      const me = member!.id;
      const b = broadcast!.id;
      const code = template!.code;
      const insert = (templateCode: string | null, broadcastId: string | null, params: object) =>
        refusal(
          tx,
          () => tx`
            INSERT INTO inbox_items (user_id, template_code, broadcast_id, params, deep_link)
            VALUES (${me}::uuid, ${templateCode}, ${broadcastId}::uuid,
                    ${JSON.stringify(params)}::text::jsonb, '')`,
        );
      expect({
        broadcast: await insert(null, b, { title: 'Hello', body: 'Body' }),
        template: await insert(code, null, {}),
        both: await insert(code, b, { title: 'Hello', body: 'Body' }),
        neither: await insert(null, null, {}),
        noTitle: await insert(null, b, { body: 'Body' }),
        numberBody: await insert(null, b, { title: 'Hello', body: 3 }),
        unknownBroadcast: await insert(null, randomUUID(), { title: 'Hello', body: 'Body' }),
      }).toEqual({
        broadcast: 'none',
        template: 'none',
        both: '23514',
        neither: '23514',
        noTitle: '23514',
        numberBody: '23514',
        unknownBroadcast: '23503',
      });
      // A broadcast with inbox rows cannot be deleted (no action: nothing deletes a broadcast).
      expect(
        await refusal(tx, () => tx`DELETE FROM broadcast_campaigns WHERE id = ${b}::uuid`),
      ).toBe('23503');
      // As the member: both rows read, both unread; no insert of its own.
      await tx`SET LOCAL ROLE app_api`;
      await tx`SELECT set_config('app.user_id', ${me}, true)`;
      const rows = await tx<{ template_code: string | null; broadcast_id: string | null }[]>`
        SELECT template_code, broadcast_id::text AS broadcast_id FROM inbox_items
         ORDER BY broadcast_id NULLS LAST`;
      expect([...rows]).toEqual([
        { template_code: null, broadcast_id: b },
        { template_code: code, broadcast_id: null },
      ]);
      // D16's unread count (unread-badge.ts: every unread row of the member) takes both kinds.
      const [count] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM inbox_items i
         WHERE i.user_id = ${me}::uuid AND i.read_at IS NULL`;
      expect(count!.n).toBe(2);
      expect(await insert(null, b, { title: 'Mine', body: 'Mine' })).toBe('42501');
    });
  });
});
