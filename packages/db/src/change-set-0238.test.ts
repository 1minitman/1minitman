import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0238_group_client_ids_purge.sql (P-0835; TRX-609; GAP-MOD12-14): purge_messages()
// now deletes group post idempotency keys (group_message_client_ids, 0134) older than
// chat.client_ids_retention_days, as it deletes chat ones, counting both in o_client_ids; a fresh
// key stays; the chat keys' pass is unchanged; a key that is not set turns both off. The function
// is still a definer with its pinned search_path, executable by app_worker alone. Every case runs
// as the owner in a transaction rolled back at its end (as 0093's own test does).
const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const inRollback = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let out: T | undefined;
  try {
    await owner.begin(async (tx) => {
      out = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out as T;
};

const purge = async (tx: Tx, batch = 1000) => {
  const [row] = await tx<{ o_client_ids: number; o_off: number }[]>`
    SELECT o_client_ids, o_off FROM purge_messages(${batch}::int)`;
  return row!;
};

/** A group post key `daysAgo` old (the table has no foreign keys: 0134). */
const groupKey = async (tx: Tx, sender: string, daysAgo: number) => {
  const key = crypto.randomUUID();
  await tx`
    INSERT INTO group_message_client_ids (sender_id, client_msg_id, group_id, message_id, created_at)
    VALUES (${sender}, ${key}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
            now() - make_interval(days => ${daysAgo}::int))`;
  return key;
};

const left = (tx: Tx, sender: string) =>
  tx<{ key: string }[]>`
    SELECT client_msg_id::text AS key FROM group_message_client_ids WHERE sender_id = ${sender}`.then(
    (rows) => rows.map((r) => r.key).sort(),
  );

describe.skipIf(!ready)('migration 0238: group post idempotency keys purged', () => {
  test('a group post key past chat.client_ids_retention_days goes, a fresh one stays, both counted in o_client_ids', async () => {
    const seen = await inRollback(async (tx) => {
      const sender = crypto.randomUUID();
      const old = await groupKey(tx, sender, 8);
      const older = await groupKey(tx, sender, 30);
      const fresh = await groupKey(tx, sender, 6);
      const result = await purge(tx);
      return { left: await left(tx, sender), fresh, counted: result.o_client_ids >= 2, old, older };
    });
    expect(seen.left).toEqual([seen.fresh]);
    expect(seen.counted).toBe(true);
  });

  test('the same batch bounds the group pass; a key not set turns it off with the chat keys', async () => {
    const seen = await inRollback(async (tx) => {
      // Only this case's old keys: the other passes have nothing of theirs to take at batch 1.
      await tx`UPDATE remote_config SET value = 'null'::jsonb
                WHERE key IN ('chat.closed_purge_days', 'chat.deleted_erase_days',
                              'chat.failures_retention_days')`;
      await tx`DELETE FROM message_client_ids
                WHERE created_at <= now() - interval '7 days'`;
      await tx`DELETE FROM group_message_client_ids
                WHERE created_at <= now() - interval '7 days'`;
      const sender = crypto.randomUUID();
      for (let i = 0; i < 3; i += 1) await groupKey(tx, sender, 9);
      const first = await purge(tx, 1);
      const afterOne = (await left(tx, sender)).length;
      await tx`UPDATE remote_config SET value = 'null'::jsonb
                WHERE key = 'chat.client_ids_retention_days'`;
      const off = await purge(tx, 10);
      return {
        first: first.o_client_ids,
        afterOne,
        off,
        afterOff: (await left(tx, sender)).length,
      };
    });
    expect(seen).toEqual({
      first: 1,
      afterOne: 2,
      // All four passes off: nothing taken, the group keys included.
      off: { o_client_ids: 0, o_off: 4 },
      afterOff: 2,
    });
  });

  test('still run as its owner with the pinned search_path; only app_worker may execute it', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE oid = 'purge_messages(int)'::regprocedure`;
    expect(fn).toEqual({ definer: true, config: ['search_path=public, pg_temp'] });
    const roles = ['app_worker', 'app_api', 'app_admin_api', 'app_queue', 'app_readonly', 'public'];
    const rows = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, 'purge_messages(int)', 'EXECUTE') AS ok
        FROM unnest(${roles}::text[]) AS r`;
    expect(Object.fromEntries(rows.map((row) => [row.role, row.ok]))).toEqual({
      app_worker: true,
      app_api: false,
      app_admin_api: false,
      app_queue: false,
      app_readonly: false,
      public: false,
    });
  });
});
