import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { eq, getTableName, inArray, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady, withSharedTablesLock } from '../test-env';
import { type Tx, withWorkerTx } from '../transactions';
import { adminUsers } from './admin';
import { users } from './identity';
import { adminMacros } from './safety';
import {
  authorKind,
  contactKind,
  contactSubmissions,
  feedback,
  helpArticles,
  helpArticleVotes,
  helpCategories,
  privacyRequestKind,
  privacyRequests,
  supportMessages,
  supportTickets,
  ticketChannel,
  ticketStatus,
  webSafetyCategory,
  webUploads,
} from './support';

// MOD-14-DB-01 (P-0537): the Support models match their tables on PostgreSQL 16 column for column
// (name, type, nullability, whether a default exists), the enums match pg_enum, and the models
// write and read back with the database's defaults. The worker login (it bypasses row-level
// security) reads the catalogue and writes the fixtures in transactions that are rolled back; the
// synthetic member is deleted in afterAll.
const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });

const TABLES: PgTable[] = [
  helpCategories,
  helpArticles,
  helpArticleVotes,
  supportTickets,
  supportMessages,
  feedback,
  adminMacros,
  contactSubmissions,
  webUploads,
  privacyRequests,
];

const ENUMS: { enumName: string; enumValues: readonly string[] }[] = [
  ticketStatus,
  ticketChannel,
  authorKind,
  contactKind,
  webSafetyCategory,
  privacyRequestKind,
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

describe.skipIf(!ready)('MOD-14 support models on PostgreSQL', () => {
  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the model columns are the table columns (name, type, null, default)',
    async (name, table) => {
      const model: ColumnShape[] = getTableConfig(table)
        .columns.map((column) => ({
          name: column.name,
          type: column.getSQLType().replace(', ', ','),
          notNull: column.notNull,
          // A generated column (help_articles.search_tsv) holds its expression as its default.
          hasDefault: column.hasDefault || column.generated !== undefined,
        }))
        .sort((x, y) => x.name.localeCompare(y.name));
      // An identity column (help_categories.id) has no default expression but is filled in.
      const database = await worker.db.execute<ColumnShape & Record<string, unknown>>(sql`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
               a.attnotnull AS "notNull", (a.atthasdef OR a.attidentity <> '') AS "hasDefault"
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

  test('a ticket, its messages and the help, contact and upload rows read back with the defaults', async () => {
    const [member] = await worker.db
      .insert(users)
      .values({ email: `mod14-db01-${randomUUID()}@example.test`, firstName: 'Synthetic' })
      .returning({ id: users.id });
    made.push(member!.id);
    const read = await rolledBack(async (tx) => {
      const [agent] = await tx
        .insert(adminUsers)
        .values({
          email: `mod14-db01-${randomUUID()}@1minit.com`,
          fullName: 'Synthetic Agent',
          displayName: 'Agent',
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
        })
        .returning({ id: adminUsers.id });
      const [category] = await tx
        .insert(helpCategories)
        .values({ key: `mod14_${randomUUID().slice(0, 8)}`, titleKey: 'help.test', icon: 'info' })
        .returning();
      const [article] = await tx
        .insert(helpArticles)
        .values({
          categoryId: category!.id,
          slug: `mod14-${randomUUID().slice(0, 8)}`,
          locale: 'en',
          title: 'Synthetic help',
          summary: 'A test article',
          bodyMd: 'Body',
        })
        .returning();
      const [vote] = await tx
        .insert(helpArticleVotes)
        .values({ articleId: article!.id, userId: member!.id, helpful: true })
        .returning();
      const [ticket] = await tx
        .insert(supportTickets)
        .values({ userId: member!.id, channel: 'in_app_chat', subject: 'Synthetic question' })
        .returning();
      const [message] = await tx
        .insert(supportMessages)
        .values({
          ticketId: ticket!.id,
          authorKind: 'member',
          authorUserId: member!.id,
          body: 'Hello',
        })
        .returning();
      const [note] = await tx
        .insert(supportMessages)
        .values({
          ticketId: ticket!.id,
          authorKind: 'agent',
          authorAdminId: agent!.id,
          body: 'Internal',
          isInternalNote: true,
        })
        .returning();
      const [rated] = await tx
        .insert(feedback)
        .values({ userId: member!.id, rating: 4, platform: 'android' })
        .returning();
      const [macro] = await tx
        .insert(adminMacros)
        .values({
          domain: 'support',
          name: `Synthetic ${randomUUID().slice(0, 8)}`,
          body: { en: 'Thanks for writing' },
        })
        .returning();
      const [contact] = await tx
        .insert(contactSubmissions)
        .values({ kind: 'safety', safetyCategory: 'scam_money', message: 'Synthetic report' })
        .returning();
      const [upload] = await tx
        .insert(webUploads)
        .values({
          purpose: 'contact_attachment',
          storageKey: `mod14/${randomUUID()}`,
          mimeType: 'application/pdf',
          bytes: 1024,
          uploadUrlExpiresAt: new Date(Date.now() + 600_000),
        })
        .returning();
      const [request] = await tx
        .insert(privacyRequests)
        .values({
          contactEmail: 'synthetic@example.test',
          kind: 'object',
          source: 'web_form',
          dueAt: new Date(Date.now() + 30 * 86_400_000),
        })
        .returning();
      const [again] = await tx.select().from(supportTickets).where(eq(supportTickets.id, ticket!.id));
      return { category, article, vote, ticket, again, message, note, rated, macro, contact, upload, request };
    });
    expect(read.category).toMatchObject({ sort: 0, isActive: true, deepLink: null });
    expect(typeof read.category!.id).toBe('number');
    expect(read.article).toMatchObject({
      steps: [],
      isPopular: false,
      status: 'draft',
      version: 1,
      helpfulYes: 0,
      helpfulNo: 0,
      viewCount: 0,
      relatedIds: [],
      appliesToPlans: [],
      platforms: ['all'],
      fallbackToEn: false,
    });
    expect(read.article!.searchTsv).toContain('synthet');
    expect(read.vote).toMatchObject({ helpful: true, openedChat: false, anonDeviceHash: null });
    expect(read.ticket).toMatchObject({ status: 'open', priority: 3, csat: null });
    expect(read.ticket!.publicRef).toMatch(/^S-\d+$/);
    expect(read.again).toEqual(read.ticket);
    expect(read.message).toMatchObject({ attachmentMediaIds: [], isInternalNote: false });
    expect(read.note).toMatchObject({ authorKind: 'agent', isInternalNote: true });
    expect(read.rated).toMatchObject({ rating: 4, platform: 'android', text: null });
    expect(read.macro).toMatchObject({ caseKinds: [], isActive: true, body: { en: 'Thanks for writing' } });
    // contact_submission_defaults(): a safety report is `SR-n`; a scam report is normal, with an SLA.
    expect(read.contact).toMatchObject({
      status: 'new',
      attachmentIds: [],
      name: null,
      priority: 'normal',
    });
    expect(read.contact!.reference).toMatch(/^SR-\d+$/);
    expect(read.contact!.slaDueAt).toBeInstanceOf(Date);
    expect(read.upload).toMatchObject({ scanStatus: 'pending', exifStripped: false });
    expect(read.request).toMatchObject({ status: 'open', evidenceMediaIds: [], source: 'web_form' });
    expect(read.request!.publicRef).toMatch(/^PR-\d+$/);
  });

  // 0138 seeds the row; 0164 (P-0567, TRX-352) makes it a 5-minute sweep that may be run from the
  // Jobs page. The row after every migration is 0164's.
  test('0138 then 0164: web_uploads.scan is catalogued as a 5-minute sweep, runnable from the Jobs page', async () => {
    const rows = await worker.db.execute<Record<string, unknown>>(sql`
      SELECT schedule, module, run_now_allowed, is_destructive, is_active, cron
        FROM worker_jobs WHERE name = 'web_uploads.scan'`);
    expect([...rows]).toEqual([
      {
        schedule: 'every 5 minutes',
        module: 'A29',
        run_now_allowed: true,
        is_destructive: false,
        is_active: true,
        cron: '*/5 * * * *',
      },
    ]);
  });
});
