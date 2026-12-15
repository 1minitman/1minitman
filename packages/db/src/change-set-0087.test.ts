import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0087_message_integrity.sql (MOD-08-API-07, P-0451; TRX-262; GAP-MOD08-23): the
// messages trigger holds for every role (tested as the owner, which bypasses row-level security and
// every grant), delete_message() and mark_read() run as their owner and only app_api may call
// them, the member's direct updates are gone, and messages has an index on id. What the functions
// write is proven in apps/api/src/modules/messaging/actions.integration.test.ts.
const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  member: process.env.DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const member = postgres(urls.member ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
  await member.end();
});

const run = crypto.randomUUID().slice(0, 8);

/** A message in a throwaway conversation, in a transaction rolled back by the caller. */
const fixture = async (tx: postgres.TransactionSql) => {
  const [a, b] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step)
    SELECT 'mi-' || ${run} || '-' || g || '@example.invalid', 'M', 'active', 10 FROM generate_series(1, 2) g
    RETURNING id::text AS id`;
  const [ua, ub] = a!.id < b!.id ? [a!.id, b!.id] : [b!.id, a!.id];
  const [c] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b) VALUES ('direct_spec', ${ua}, ${ub}) RETURNING id::text AS id`;
  const [m] = await tx<{ id: string }[]>`
    INSERT INTO messages (conversation_id, sender_id, body) VALUES (${c!.id}, ${ua}, 'original')
    RETURNING id::text AS id`;
  return m!.id;
};

class Rollback extends Error {}

/** The SQLSTATE and message an update raised, or 'ok', inside a rolled-back transaction. */
const attempt = async (
  db: postgres.Sql,
  run: (tx: postgres.TransactionSql, id: string) => Promise<unknown>,
  setup?: (tx: postgres.TransactionSql, id: string) => Promise<unknown>,
) => {
  let seen = 'ok';
  try {
    await owner.begin(async (tx) => {
      const id = await fixture(tx);
      if (setup) await setup(tx, id);
      if (db === owner) {
        await tx`SAVEPOINT s`;
        try {
          await run(tx, id);
        } catch (error) {
          const e = error as { code?: string; message?: string };
          seen = `${e.code} ${e.message}`;
        }
      }
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return seen;
};

describe.skipIf(!ready || !urls.member)('migration 0087: message integrity', () => {
  test('the owner cannot undelete, move a delete, or change a body; it may NULL the body of a deleted row only', async () => {
    const del = (tx: postgres.TransactionSql, id: string) =>
      tx`UPDATE messages SET deleted_at = now() - interval '1 hour' WHERE id = ${id}`;
    expect(
      await attempt(
        owner,
        (tx, id) => tx`UPDATE messages SET deleted_at = NULL WHERE id = ${id}`,
        del,
      ),
    ).toBe('55000 message delete is final');
    expect(
      await attempt(
        owner,
        (tx, id) => tx`UPDATE messages SET deleted_at = now() WHERE id = ${id}`,
        del,
      ),
    ).toBe('55000 message delete is final');
    expect(
      await attempt(owner, (tx, id) => tx`UPDATE messages SET body = 'edited' WHERE id = ${id}`),
    ).toBe('55000 message body is final');
    expect(
      await attempt(owner, (tx, id) => tx`UPDATE messages SET body = NULL WHERE id = ${id}`),
    ).toBe('55000 message body is final');
    expect(
      await attempt(owner, (tx, id) => tx`UPDATE messages SET body = NULL WHERE id = ${id}`, del),
    ).toBe('ok');
    expect(
      await attempt(
        owner,
        (tx, id) => tx`UPDATE messages SET body = 'x', deleted_at = now() WHERE id = ${id}`,
      ),
    ).toBe('55000 message body is final');
    // The first delete itself, and an update of another column, pass.
    expect(await attempt(owner, del)).toBe('ok');
    expect(
      await attempt(
        owner,
        (tx, id) => tx`UPDATE messages SET safety_verdict = 'warned' WHERE id = ${id}`,
      ),
    ).toBe('ok');
  });

  test('the trigger holds on a partition other than the current month (a 2099 row, in the default partition)', async () => {
    let seen = '';
    try {
      await owner.begin(async (tx) => {
        const id = await fixture(tx);
        const [moved] = await tx<{ id: string }[]>`
          INSERT INTO messages (conversation_id, sender_id, body, created_at)
          SELECT conversation_id, sender_id, 'future', TIMESTAMPTZ '2099-01-15' FROM messages WHERE id = ${id}
          RETURNING id::text AS id`;
        await tx`SAVEPOINT s`;
        try {
          await tx`UPDATE messages SET body = 'edited' WHERE id = ${moved!.id}`;
          seen = 'ok';
        } catch (error) {
          seen = (error as { message: string }).message;
        }
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(seen).toBe('message body is final');
  });

  test('both functions run as their owner with pg_temp last; only app_api may execute them', async () => {
    for (const signature of ['delete_message(uuid, uuid)', 'mark_read(uuid, uuid, uuid)']) {
      const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
        SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = ${signature}::regprocedure`;
      expect([signature, fn]).toEqual([
        signature,
        { definer: true, config: ['search_path=public, pg_temp'] },
      ]);
      const roles = [
        'app_api',
        'app_admin_api',
        'app_worker',
        'app_queue',
        'app_readonly',
        'public',
      ];
      const rows = await owner<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, ${signature}, 'EXECUTE') AS ok FROM unnest(${roles}::text[]) AS r`;
      expect([signature, Object.fromEntries(rows.map((row) => [row.role, row.ok]))]).toEqual([
        signature,
        {
          app_api: true,
          app_admin_api: false,
          app_worker: false,
          app_queue: false,
          app_readonly: false,
          public: false,
        },
      ]);
    }
  });

  test('the member API login with no member set is refused by both', async () => {
    const id = crypto.randomUUID();
    await expect(
      member`SELECT * FROM delete_message(${id}::uuid, ${id}::uuid)`,
    ).rejects.toMatchObject({
      code: '42501',
      message: 'member context required',
    });
    await expect(
      member`SELECT * FROM mark_read(${id}::uuid, ${id}::uuid, ${id}::uuid)`,
    ).rejects.toMatchObject({
      code: '42501',
      message: 'member context required',
    });
  });

  test('the member grants: no update on messages, no read position or unread count; the own settings stay', async () => {
    const rows = await owner<{ col: string; ok: boolean }[]>`
      SELECT c AS col, has_column_privilege('app_api', 'conversation_participants', c, 'UPDATE') AS ok
        FROM unnest(ARRAY['last_read_message_id', 'last_read_at', 'unread_count', 'muted_until',
                          'archived_at', 'send_read_receipts']) AS c`;
    expect(Object.fromEntries(rows.map((row) => [row.col, row.ok]))).toEqual({
      last_read_message_id: false,
      last_read_at: false,
      unread_count: false,
      muted_until: true,
      archived_at: true,
      send_read_receipts: true,
    });
    const [messages] = await owner<{ body: boolean; deleted: boolean; any: boolean }[]>`
      SELECT has_column_privilege('app_api', 'messages', 'body', 'UPDATE') AS body,
             has_column_privilege('app_api', 'messages', 'deleted_at', 'UPDATE') AS deleted,
             has_any_column_privilege('app_api', 'messages', 'UPDATE') AS any`;
    expect(messages).toEqual({ body: false, deleted: false, any: false });
  });

  test('messages has an index on id', async () => {
    const [row] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_indexes WHERE tablename = 'messages' AND indexname = 'idx_messages_id'`;
    expect(row!.n).toBe(1);
  });
});
