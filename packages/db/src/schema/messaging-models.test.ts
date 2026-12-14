import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { getTableName, inArray, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady, withSharedTablesLock } from '../test-env';
import { type Tx, withWorkerTx } from '../transactions';
import { users } from './identity';
import {
  callFeedback,
  callKind,
  calls,
  callStatus,
  conversationKind,
  conversationParticipants,
  conversations,
  conversationState,
  dmKind,
  dmRequests,
  dmStatus,
  feeling,
  introDecision,
  introDecisions,
  introMessages,
  introSessions,
  introStatus,
  messageAttachments,
  messageClientIds,
  messageFailures,
  messageKind,
  messageReactions,
  messages,
  safetyVerdict,
  sendFailure,
} from './messaging';

// MOD-08-DB-01 (P-0438): the intro, chat, Direct Spec and call models match their tables on
// PostgreSQL 16 column for column (name, type, nullability, whether a default exists), the
// enums match pg_enum, and the models write and read back with the database's defaults. The
// worker login (it bypasses row-level security) reads the catalogue and writes the fixtures in
// transactions that are rolled back; the synthetic members are deleted in afterAll.
const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });

const TABLES: PgTable[] = [
  introSessions,
  introMessages,
  introDecisions,
  conversations,
  conversationParticipants,
  messages,
  messageClientIds,
  messageAttachments,
  messageReactions,
  messageFailures,
  dmRequests,
  calls,
  callFeedback,
];

const ENUMS: { enumName: string; enumValues: readonly string[] }[] = [
  introStatus,
  introDecision,
  conversationKind,
  conversationState,
  messageKind,
  safetyVerdict,
  sendFailure,
  dmKind,
  dmStatus,
  callKind,
  callStatus,
  feeling,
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
    .values({ email: `mod08-db01-${randomUUID()}@example.test`, firstName: 'Synthetic' })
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

describe.skipIf(!ready)('MOD-08 messaging models on PostgreSQL', () => {
  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the model columns are the table columns (name, type, null, default)',
    async (name, table) => {
      const model: ColumnShape[] = getTableConfig(table)
        .columns.map((column) => ({
          name: column.name,
          type: column.getSQLType(),
          notNull: column.notNull,
          hasDefault: column.hasDefault,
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

  test('messages is the partitioned parent (monthly by created_at, with a default partition)', async () => {
    const [parent] = await worker.db.execute<{ strategy: string; key: string }>(sql`
      SELECT p.partstrat AS strategy, pg_get_partkeydef(p.partrelid) AS key
        FROM pg_partitioned_table p WHERE p.partrelid = 'messages'::regclass`);
    expect(parent).toEqual({ strategy: 'r', key: 'RANGE (created_at)' });
    const children = await worker.db.execute<{ name: string }>(sql`
      SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'messages'::regclass`);
    expect(children.map((row) => row.name)).toContain('messages_default');
  });

  test('a thread written through the models reads back with the database defaults', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const [low, high] = a < b ? [a, b] : [b, a];
    const read = await rolledBack(async (tx) => {
      const [match] = await tx.execute<{ id: string }>(sql`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${low}::uuid, ${high}::uuid, 'match', now() + interval '1 day')
        RETURNING id::text AS id`);
      const [intro] = await tx
        .insert(introSessions)
        .values({ matchId: match!.id, userA: low, userB: high, expiresAt: new Date(Date.now() + 864e5) })
        .returning();
      const [introMessage] = await tx
        .insert(introMessages)
        .values({ introSessionId: intro!.id, senderId: a, kind: 'text', body: 'Synthetic hello' })
        .returning();
      await tx
        .insert(introDecisions)
        .values({ introSessionId: intro!.id, userId: a, decision: 'keep' });
      const [conversation] = await tx
        .insert(conversations)
        .values({ kind: 'match', userA: low, userB: high, matchId: match!.id })
        .returning();
      const [participant] = await tx
        .insert(conversationParticipants)
        .values({ conversationId: conversation!.id, userId: a })
        .returning();
      const [message] = await tx
        .insert(messages)
        .values({ conversationId: conversation!.id, senderId: a, body: 'Synthetic text' })
        .returning();
      await tx.insert(messageClientIds).values({
        senderId: a,
        clientMsgId: randomUUID(),
        conversationId: conversation!.id,
        messageId: message!.id,
      });
      const [reaction] = await tx
        .insert(messageReactions)
        .values({
          conversationId: conversation!.id,
          messageId: message!.id,
          messageCreatedAt: message!.createdAt,
          userId: b,
          emoji: '+1',
        })
        .returning();
      const [failure] = await tx
        .insert(messageFailures)
        .values({ conversationId: conversation!.id, senderId: a, clientMsgId: randomUUID(), reason: 'safety_filter' })
        .returning();
      const [request] = await tx
        .insert(dmRequests)
        .values({ conversationId: conversation!.id, senderId: a, recipientId: b, kind: 'direct_spec', note: 'Synthetic note' })
        .returning();
      const [call] = await tx
        .insert(calls)
        .values({ conversationId: conversation!.id, callerId: a, calleeId: b, kind: 'audio', dailyRoomName: `test-${randomUUID()}` })
        .returning();
      await tx.insert(callFeedback).values({ callId: call!.id, userId: a, feeling: 'great' });
      const attachments = await tx.select().from(messageAttachments).limit(0);
      return { intro, introMessage, conversation, participant, message, reaction, failure, request, call, attachments };
    });

    expect(read.intro).toMatchObject({ status: 'waiting', durationS: 60, untimed: false, outcome: null, decideBy: null });
    expect(read.introMessage).toMatchObject({ safetyVerdict: 'clean', kept: false, transcript: null });
    expect((read.introMessage!.deleteAfter.getTime() - Date.now()) / 864e5).toBeCloseTo(30, 0);
    expect(read.conversation).toMatchObject({ state: 'open', messageCount: 0, closedAt: null, openedVia: null });
    expect(read.participant).toMatchObject({ holdsSlot: false, unreadCount: 0, sendReadReceipts: null });
    expect(read.message).toMatchObject({ kind: 'text', safetyFlags: [], safetyVerdict: 'clean', deletedAt: null });
    // The key timestamp keeps its microseconds: the reaction's foreign key found the message.
    expect(read.message?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+\+00$/);
    expect(read.reaction?.messageCreatedAt).toBe(read.message!.createdAt);
    expect(read.reaction?.emoji).toBe('+1');
    expect(read.failure).toMatchObject({ matchedRuleIds: [], retryCount: 0, bodyHash: null, resolution: null });
    expect(read.request).toMatchObject({ status: 'pending', isCrossBorder: false, respondedAt: null });
    expect((read.request!.expiresAt.getTime() - Date.now()) / 864e5).toBeCloseTo(14, 0);
    expect(read.call).toMatchObject({ status: 'ringing', durationS: null });
    expect(read.attachments).toEqual([]);
  });
});
