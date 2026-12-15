import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0134_groups_schema_gaps.sql (MOD-12-DB-01, P-0530; TRX-315; GAP-MOD12-03,
// GAP-MOD12-04): `group_message_client_ids` with its key, BRIN index and row-level security (a
// member reads their own keys and adds one only as the sender of a group they are active in), and
// the `group_messages.user` policy. Every case runs in an owner transaction that is rolled back.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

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

/** `body` as the member API for `memberId`: the value, or the error code. */
const asMember = async <T>(tx: Tx, memberId: string, body: () => Promise<T>) => {
  await tx`SAVEPOINT s`;
  try {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    await tx.unsafe('SET LOCAL ROLE app_api');
    const value = await body();
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
    await tx`RELEASE SAVEPOINT s`;
    return value;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT s`;
    return (error as { code?: string }).code ?? 'error';
  }
};

const person = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, country) VALUES (${`gr.${run}.${n}@example.test`}, 'NG')
    RETURNING id::text AS id`;
  return row!.id;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0134 · the Groups schema gaps', () => {
  test('GAP-MOD12-03: the key table, its BRIN index, row-level security without FORCE, and the member API may read and add', async () => {
    const [table] = await owner<{ rls: boolean; forced: boolean }[]>`
      SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class
       WHERE oid = 'group_message_client_ids'::regclass`;
    const key = await owner<{ name: string }[]>`
      SELECT a.attname AS name FROM pg_index i
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
       WHERE i.indrelid = 'group_message_client_ids'::regclass AND i.indisprimary
       ORDER BY array_position(i.indkey::int2[], a.attnum)`;
    const [brin] = await owner<{ def: string }[]>`
      SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'idx_group_msg_client_ids_brin'`;
    const policies = await owner<{ name: string; cmd: string }[]>`
      SELECT policyname AS name, cmd FROM pg_policies
       WHERE tablename = 'group_message_client_ids' ORDER BY policyname`;
    const [grants] = await owner<Record<string, boolean>[]>`
      SELECT has_table_privilege('app_api', 'group_message_client_ids', 'SELECT') AS api_read,
             has_table_privilege('app_api', 'group_message_client_ids', 'INSERT') AS api_add,
             has_table_privilege('app_worker', 'group_message_client_ids', 'DELETE') AS worker_purge`;
    expect({
      table,
      key: key.map((k) => k.name),
      brin: brin?.def.includes('USING brin (created_at)'),
      policies: policies.map((p) => ({ ...p })),
      grants,
    }).toEqual({
      table: { rls: true, forced: false },
      key: ['sender_id', 'client_msg_id'],
      brin: true,
      policies: [
        { name: 'group_message_client_ids_add', cmd: 'INSERT' },
        { name: 'group_message_client_ids_own_read', cmd: 'SELECT' },
      ],
      grants: { api_read: true, api_add: true, worker_purge: true },
    });
  });

  test('a member adds a key only as the sender of a group they are active in, and reads only their own', async () => {
    const seen = await rolledBack(async (tx) => {
      const [ownerId, active, pending, outsider] = [
        await person(tx),
        await person(tx),
        await person(tx),
        await person(tx),
      ];
      const [group] = await tx<{ id: string }[]>`
        INSERT INTO groups (owner_id, name, guidelines_accepted_at)
        VALUES (${ownerId}, 'Synthetic runners', now()) RETURNING id::text AS id`;
      const g = group!.id;
      // A second group the active member is not in.
      const [elsewhere] = await tx<{ id: string }[]>`
        INSERT INTO groups (owner_id, name, guidelines_accepted_at)
        VALUES (${outsider}, 'Synthetic swimmers', now()) RETURNING id::text AS id`;
      await tx`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${elsewhere!.id}, ${outsider}, 'owner', 'active', now())`;
      await tx`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at, requested_at) VALUES
          (${g}, ${ownerId}, 'owner', 'active', now(), NULL),
          (${g}, ${active}, 'member', 'active', now(), NULL),
          (${g}, ${pending}, 'member', 'pending_approval', NULL, now())`;
      const add = (as: string, sender: string, groupId = g) =>
        asMember(tx, as, async () => {
          await tx`
            INSERT INTO group_message_client_ids (sender_id, client_msg_id, group_id, message_id)
            VALUES (${sender}, gen_random_uuid(), ${groupId}, gen_random_uuid())`;
          return 'ok';
        });
      const count = (as: string) =>
        asMember(tx, as, async () => {
          const [row] = await tx<{ n: number }[]>`
            SELECT count(*)::int AS n FROM group_message_client_ids WHERE group_id = ${g}::uuid`;
          return row!.n;
        });
      return {
        active: await add(active, active),
        asSomeoneElse: await add(active, ownerId),
        // Active in this group, but the key names another group (review, 15 Dec 2026).
        otherGroup: await add(active, active, elsewhere!.id),
        pending: await add(pending, pending),
        outsider: await add(outsider, outsider),
        owner: await add(ownerId, ownerId),
        reads: {
          active: await count(active),
          owner: await count(ownerId),
          outsider: await count(outsider),
        },
      };
    });
    expect(seen).toEqual({
      active: 'ok',
      asSomeoneElse: '42501',
      otherGroup: '42501',
      pending: '42501',
      outsider: '42501',
      owner: 'ok',
      reads: { active: 1, owner: 1, outsider: 0 },
    });
  });

  test('GAP-MOD12-04: group posts have their own policy, 30 a minute per account', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, scope, max_requests, window_seconds, lockout_seconds, algorithm, applies_to,
             is_active, description
        FROM rate_limit_policies WHERE key = 'group_messages.user'`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      {
        key: 'group_messages.user',
        scope: 'account',
        max_requests: 30,
        window_seconds: 60,
        lockout_seconds: null,
        algorithm: 'sliding_window',
        applies_to: 'POST /v1/groups/*/messages',
        is_active: true,
        description: 'Group messages per minute',
      },
    ]);
  });
});
