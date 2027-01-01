import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { getTableName, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withWorkerTx } from '../transactions';
import {
  CAREERS_JOBS_APPLY_METHOD,
  CAREERS_JOBS_EMPLOYMENT_TYPE,
  CAREERS_JOBS_REMOTE_POLICY,
  CAREERS_JOBS_SALARY_PERIOD,
  careersJobs,
  CMS_PUBLISH_RUNS_STATUS,
  CMS_PUBLISH_RUNS_TRIGGER,
  cmsPublishRuns,
  CONTENT_REVISIONS_ENTITY_TYPE,
  CONTENT_REVISIONS_KIND,
  contentRevisions,
  FAQS_TOPICS,
  faqs,
  INVESTOR_DOCUMENTS_KIND,
  INVESTOR_DOCUMENTS_VISIBILITY,
  investorDocumentGrants,
  investorDocuments,
  JOB_APPLICATIONS_RIGHT_TO_WORK,
  JOB_APPLICATIONS_STATUS,
  jobApplications,
  journalArticles,
  journalAuthors,
  journalCategories,
  MEDIA_LIBRARY_KIND,
  MEDIA_LIBRARY_LICENCE,
  MEDIA_LIBRARY_STATUS,
  mediaLibrary,
  PRESS_ITEMS_KIND,
  pressItems,
  REDIRECTS_SOURCE,
  redirects,
  SITE_BLOCKS_KIND,
  SITE_PAGE_SECTIONS_SURFACE,
  SITE_PAGES_DEFAULT_STORE_BEHAVIOUR,
  SITE_PAGES_NAV_VISIBILITY,
  SITE_PAGES_PAGE_TYPE,
  SITE_PAGES_TEMPLATE,
  siteBlocks,
  sitePages,
  sitePageSections,
  STORIES_CONSENT_STATUS,
  stories,
  storyConsents,
  WAITLIST_ENTRIES_CHANNEL,
  WAITLIST_ENTRIES_I_AM,
  WAITLIST_ENTRIES_SRC,
  WAITLIST_ENTRIES_STATUS,
  waitlistEntries,
  waitlistUnsubscribeTokens,
  MEDIA_OBJECT_DELETIONS_BUCKET,
  MEDIA_OBJECT_DELETIONS_SOURCE,
  mediaObjectDeletions,
  WEB_REDIRECTS_DAILY_EVENT,
  WEB_REDIRECTS_DAILY_STORE,
  webRedirectsDaily,
} from './cms';

// MOD-15-DB-01 (P-0553): the CMS and public website models match their tables on PostgreSQL 16
// column for column (name, type, nullability, whether a default exists), every value list is its
// CHECK's list, and the models write and read back with the database's defaults. The worker login
// (it bypasses row-level security) reads the catalogue and writes the fixtures in a transaction
// that is rolled back, so nothing is left behind.
const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });

const TABLES: PgTable[] = [
  sitePages,
  sitePageSections,
  siteBlocks,
  mediaLibrary,
  redirects,
  contentRevisions,
  cmsPublishRuns,
  faqs,
  stories,
  storyConsents,
  careersJobs,
  jobApplications,
  investorDocuments,
  investorDocumentGrants,
  pressItems,
  journalArticles,
  journalCategories,
  journalAuthors,
  waitlistEntries,
  waitlistUnsubscribeTokens,
  webRedirectsDaily,
  mediaObjectDeletions,
];

/** Each value list with the table and column whose CHECK it mirrors. */
const LISTS: [string, string, readonly string[]][] = [
  ['site_pages', 'default_store_behaviour', SITE_PAGES_DEFAULT_STORE_BEHAVIOUR],
  ['site_pages', 'nav_visibility', SITE_PAGES_NAV_VISIBILITY],
  ['site_pages', 'page_type', SITE_PAGES_PAGE_TYPE],
  ['site_pages', 'template', SITE_PAGES_TEMPLATE],
  ['site_page_sections', 'surface', SITE_PAGE_SECTIONS_SURFACE],
  ['site_blocks', 'kind', SITE_BLOCKS_KIND],
  ['media_library', 'kind', MEDIA_LIBRARY_KIND],
  ['media_library', 'licence', MEDIA_LIBRARY_LICENCE],
  ['media_library', 'status', MEDIA_LIBRARY_STATUS],
  ['redirects', 'source', REDIRECTS_SOURCE],
  ['content_revisions', 'entity_type', CONTENT_REVISIONS_ENTITY_TYPE],
  ['content_revisions', 'kind', CONTENT_REVISIONS_KIND],
  ['cms_publish_runs', 'status', CMS_PUBLISH_RUNS_STATUS],
  ['cms_publish_runs', 'trigger', CMS_PUBLISH_RUNS_TRIGGER],
  ['faqs', 'topics', FAQS_TOPICS],
  ['stories', 'consent_status', STORIES_CONSENT_STATUS],
  ['careers_jobs', 'apply_method', CAREERS_JOBS_APPLY_METHOD],
  ['careers_jobs', 'employment_type', CAREERS_JOBS_EMPLOYMENT_TYPE],
  ['careers_jobs', 'remote_policy', CAREERS_JOBS_REMOTE_POLICY],
  ['careers_jobs', 'salary_period', CAREERS_JOBS_SALARY_PERIOD],
  ['job_applications', 'right_to_work', JOB_APPLICATIONS_RIGHT_TO_WORK],
  ['job_applications', 'status', JOB_APPLICATIONS_STATUS],
  ['investor_documents', 'kind', INVESTOR_DOCUMENTS_KIND],
  ['investor_documents', 'visibility', INVESTOR_DOCUMENTS_VISIBILITY],
  ['press_items', 'kind', PRESS_ITEMS_KIND],
  ['waitlist_entries', 'channel', WAITLIST_ENTRIES_CHANNEL],
  ['waitlist_entries', 'i_am', WAITLIST_ENTRIES_I_AM],
  ['waitlist_entries', 'src', WAITLIST_ENTRIES_SRC],
  ['waitlist_entries', 'status', WAITLIST_ENTRIES_STATUS],
  ['web_redirects_daily', 'event', WEB_REDIRECTS_DAILY_EVENT],
  ['web_redirects_daily', 'store', WEB_REDIRECTS_DAILY_STORE],
  ['media_object_deletions', 'bucket', MEDIA_OBJECT_DELETIONS_BUCKET],
  ['media_object_deletions', 'source', MEDIA_OBJECT_DELETIONS_SOURCE],
];

interface ColumnShape {
  name: string;
  type: string;
  notNull: boolean;
  hasDefault: boolean;
}

let worker: Database;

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

/** The quoted values of a CHECK definition (`'a'::text`), in order. */
const quoted = (definition: string): string[] => {
  const values: string[] = [];
  let at = definition.indexOf("'");
  while (at >= 0) {
    const end = definition.indexOf("'", at + 1);
    values.push(definition.slice(at + 1, end));
    at = definition.indexOf("'", end + 1);
  }
  return values;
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
  if (ready) await worker.close();
});

describe.skipIf(!ready)('MOD-15 CMS models on PostgreSQL', () => {
  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the model columns are the table columns (name, type, null, default)',
    async (name, table) => {
      const model: ColumnShape[] = getTableConfig(table)
        .columns.map((column) => ({
          name: column.name,
          type: column.getSQLType().replace(', ', ','),
          notNull: column.notNull,
          // An identity column (journal_categories.id) has no default expression but is filled in.
          hasDefault: column.hasDefault || column.generatedIdentity !== undefined,
        }))
        .sort((x, y) => x.name.localeCompare(y.name));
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

  test.each(LISTS.map(([table, column, values]) => [`${table}.${column}`, table, column, values]))(
    '%s: the value list is the CHECK list, in order',
    async (_label, table, column, values) => {
      const rows = await worker.db.execute<{ definition: string }>(sql`
        SELECT pg_get_constraintdef(c.oid) AS definition
          FROM pg_constraint c
         WHERE c.conrelid = ${table}::regclass AND c.contype = 'c'
           AND (pg_get_constraintdef(c.oid) LIKE ${`CHECK ((${column} = ANY (ARRAY[%`}
             OR pg_get_constraintdef(c.oid) LIKE ${`CHECK ((${column} <@ ARRAY[%`})`);
      expect(rows.length).toBe(1);
      expect([...values]).toEqual(quoted(rows[0]!.definition));
    },
  );

  test('a page, a section, a block and a media item read back with the defaults', async () => {
    const tag = randomUUID().slice(0, 8);
    const read = await rolledBack(async (tx) => {
      const [media] = await tx
        .insert(mediaLibrary)
        .values({
          storageKey: `cms/${randomUUID()}/${tag}.svg`,
          kind: 'svg',
          mimeType: 'image/svg+xml',
          bytes: 120,
          decorative: true,
          licence: 'owned',
          licenceRef: 'synthetic',
        })
        .returning();
      const [block] = await tx
        .insert(siteBlocks)
        .values({ key: `mod15_${tag}`, locale: 'en', kind: 'family_strip', content: {} })
        .returning();
      const [page] = await tx
        .insert(sitePages)
        .values({ slug: `/mod15-${tag}`, locale: 'en', template: 'about', title: 'Synthetic' })
        .returning();
      const [section] = await tx
        .insert(sitePageSections)
        .values({ pageId: page!.id, position: 0, blockId: block!.id })
        .returning();
      return { media: media!, block: block!, page: page!, section: section! };
    });
    expect(read.media).toMatchObject({
      renditions: [],
      internalOnly: false,
      isRealMemberOrModel: false,
      // 0237: a new row is uploading until the API's complete check makes it ready.
      status: 'uploading',
      version: 1,
      sha256: null,
    });
    expect(read.block).toMatchObject({ status: 'draft', reusable: true, version: 1 });
    expect(read.page).toMatchObject({
      status: 'draft',
      pageType: 'standard',
      navVisibility: 'hidden',
      defaultStoreBehaviour: 'auto',
      noindex: false,
    });
    expect(read.section).toMatchObject({ isVisible: true, surface: 'bg', inlineContent: null });
  });
});
