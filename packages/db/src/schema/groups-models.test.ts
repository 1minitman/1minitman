import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { getTableName, inArray, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady, withSharedTablesLock } from '../test-env';
import { type Tx, withWorkerTx } from '../transactions';
import { users } from './identity';
import {
  groupInvites,
  groupJoinRule,
  groupMemberStatus,
  groupMembers,
  groupMessageClientIds,
  groupMessageReactions,
  groupMessages,
  groupPostRule,
  groupRole,
  groupRules,
  groups,
  groupStatus,
  inviteStatus,
} from './groups';

// MOD-12-DB-01 (P-0530): the Groups models match their tables on PostgreSQL 16 column for column
// (name, type, nullability, whether a default exists), the enums match pg_enum, and the models
// write and read back with the database's defaults. The worker login (it bypasses row-level
// security) reads the catalogue and writes the fixtures in transactions that are rolled back; the
// synthetic members are deleted in afterAll.
const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });

const TABLES: PgTable[] = [
  groups,
  groupRules,
  groupMembers,
  groupInvites,
  groupMessages,
  groupMessageReactions,
  groupMessageClientIds,
];

const ENUMS: { enumName: string; enumValues: readonly string[] }[] = [
  groupJoinRule,
  groupPostRule,
  groupStatus,
  groupRole,
  groupMemberStatus,
  inviteStatus,
];

interface ColumnShape {
  name: string;
  type: string;
  notNull: boolean;
  hasDefault: boolean;
}

let worker: Database;
const made: string[] = [];

class Rollback extends Error {}
/** Runs `fn` in a worker transaction that is always rolled back; returns what `fn` returned. */
const rolledBack = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await withWorkerTx(worker, async (tx) => {
    value = await fn(tx);
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw error;
  });
  return value as T;
};

const newMember = async (): Promise<string> => {
  const [row] = await worker.db
    .insert(users)
    .values({ email: `mod12-db01-${randomUUID()}@example.test`, firstName: 'Synthetic' })
    .returning({ id: users.id });
  made.push(row!.id);
  return row!.id;
};

beforeAll(() => {
  if (!ready) return;
  worker = createDatabase({
    url: url ?? '',
    surface: 'worker',
    appEnv: 'staging',
    max: 1,
    applicationName: 'db-tests',
  });
});

afterAll(async () => {
  if (ready && made.length > 0) {
    // Deleting users cascades into partitioned tables: wait for partition DDL of other suites.
    await withSharedTablesLock(async () => {
      await worker.db.delete(users).where(inArray(users.id, made));
    });
  }
  if (ready) await worker.close();
}, 120_000);

describe.skipIf(!ready)('MOD-12 groups models on PostgreSQL', () => {
  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the model columns are the table columns (name, type, null, default)',
    async (name, table) => {
      const model: ColumnShape[] = getTableConfig(table)
        .columns.map((column) => ({
          name: column.name,
          // format_type writes no space after the comma: geography(Point,4326).
          type: column.getSQLType().replace(', ', ','),
          notNull: column.notNull,
          // A generated column (groups.search_tsv) holds its expression as its default.
          hasDefault: column.hasDefault || column.generated !== undefined,
        }))
        .sort((x, y) => x.name.localeCompare(y.name));
      const database = await worker.db.execute<ColumnShape & Record<string, unknown>>(sql`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
               a.attnotnull AS "notNull", a.atthasdef AS "hasDefault"
          FROM pg_attribute a
         WHERE a.attrelid = ${name}::regclass AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attname`);
      expect(model).toEqual(
        [...database].sort((x, y) => x.name.localeCompare(y.name)) as ColumnShape[],
      );
    },
  );

  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the primary key is the modelled one',
    async (name, table) => {
      const config = getTableConfig(table);
      const modelled = [
        ...config.columns.filter((column) => column.primary).map((column) => column.name),
        ...config.primaryKeys.flatMap((key) => key.columns.map((column) => column.name)),
      ];
      const rows = await worker.db.execute<{ name: string }>(sql`
        SELECT a.attname AS name
          FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
         WHERE i.indrelid = ${name}::regclass AND i.indisprimary
         ORDER BY array_position(i.indkey::int2[], a.attnum)`);
      expect(modelled).toEqual(rows.map((row) => row.name));
    },
  );

  test.each(ENUMS.map((pgEnum) => [pgEnum.enumName, pgEnum] as const))(
    'enum %s: the model values are the database labels, in order',
    async (name, pgEnum) => {
      const rows = await worker.db.execute<{ label: string }>(sql`
        SELECT e.enumlabel AS label FROM pg_enum e
         WHERE e.enumtypid = ${name}::regtype ORDER BY e.enumsortorder`);
      expect([...pgEnum.enumValues]).toEqual(rows.map((row) => row.label));
    },
  );

  test('group_messages is the partitioned parent (monthly by created_at, with a default partition)', async () => {
    const [parent] = await worker.db.execute<{ strategy: string; key: string }>(sql`
      SELECT p.partstrat AS strategy, pg_get_partkeydef(p.partrelid) AS key
        FROM pg_partitioned_table p WHERE p.partrelid = 'group_messages'::regclass`);
    expect(parent).toEqual({ strategy: 'r', key: 'RANGE (created_at)' });
    const children = await worker.db.execute<{ name: string }>(sql`
      SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'group_messages'::regclass`);
    expect(children.map((row) => row.name)).toContain('group_messages_default');
  });

  test('a group written through the models reads back with the database defaults', async () => {
    const [owner, member] = [await newMember(), await newMember()];
    const read = await rolledBack(async (tx) => {
      const [group] = await tx
        .insert(groups)
        .values({
          ownerId: owner,
          name: 'Synthetic readers',
          description: 'Books on Sundays',
          guidelinesAcceptedAt: new Date(),
        })
        .returning();
      const [rule] = await tx
        .insert(groupRules)
        .values({ groupId: group!.id, position: 1, text: 'Be kind' })
        .returning();
      const [owned] = await tx
        .insert(groupMembers)
        .values({ groupId: group!.id, userId: owner, role: 'owner', joinedAt: new Date() })
        .returning();
      const [invite] = await tx
        .insert(groupInvites)
        .values({ groupId: group!.id, inviterId: owner, inviteeId: member })
        .returning();
      const [message] = await tx
        .insert(groupMessages)
        .values({ groupId: group!.id, senderId: owner, body: 'Synthetic hello' })
        .returning();
      const [reaction] = await tx
        .insert(groupMessageReactions)
        .values({
          groupId: group!.id,
          messageId: message!.id,
          messageCreatedAt: message!.createdAt,
          userId: owner,
          emoji: '+1',
        })
        .returning();
      const [key] = await tx
        .insert(groupMessageClientIds)
        .values({ senderId: owner, clientMsgId: randomUUID(), groupId: group!.id, messageId: message!.id })
        .returning();
      const [search] = await tx.execute<{ hit: boolean }>(sql`
        SELECT search_tsv @@ to_tsquery('simple', 'sundays') AS hit FROM groups WHERE id = ${group!.id}::uuid`);
      return { group, rule, owned, invite, message, reaction, key, search };
    });

    expect(read.group).toMatchObject({
      joinRule: 'public',
      postRule: 'premium_plus',
      status: 'pending_review',
      maxMembers: 500,
      memberCount: 1,
      topic: 'other',
      iconKey: null,
      slug: null,
      deletedAt: null,
    });
    // The generated search column is the database's: it found the description's word.
    expect(read.search).toEqual({ hit: true });
    expect(read.rule).toMatchObject({ position: 1, text: 'Be kind' });
    expect(read.owned).toMatchObject({ role: 'owner', status: 'active', muted: false, unreadCount: 0 });
    expect(read.invite).toMatchObject({ status: 'pending', respondedAt: null });
    expect((read.invite!.expiresAt.getTime() - Date.now()) / 864e5).toBeCloseTo(14, 0);
    expect(read.message).toMatchObject({ kind: 'text', isPinned: false, safetyFlags: [], deletedAt: null });
    // The key timestamp keeps its microseconds: the reaction's foreign key found the message.
    expect(read.message?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+\+00$/);
    expect(read.reaction?.messageCreatedAt).toBe(read.message!.createdAt);
    expect(read.key?.messageId).toBe(read.message!.id);
  });
});
