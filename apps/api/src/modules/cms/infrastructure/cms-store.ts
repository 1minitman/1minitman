import type { FieldError } from '@1minitman/contracts';
import { CMS_INVESTOR_FIGURE_KINDS, type CmsWorkflowStep } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditContext, type AuditFn } from '../../admin-access';
import { clearedByEdit, collectionIssues } from '../domain/collections';
import {
  blockIssues,
  contentIssue,
  contentToken,
  LOCALISED_TABLES,
  mapDatabaseRefusal,
  sectionIssues,
  statusAfterEdit,
  STEPS,
  type ContentStatus,
  type ContentTable,
  type SectionForCheck,
  fieldErrorsOf,
} from '../domain/content';
import {
  validatePublish,
  type MediaFacts,
  type PublishFacts,
  type SectionFacts,
  type StoryConsentFacts,
} from '../domain/validator';
import { queuePublishRun } from './publish-queue';

/*
 * The A28 pages, sections and blocks store (MOD-15-API-02, P-0571; TRX-356). Every write runs as
 * the admin API in one audited transaction (`withAuditedAdminTx`): it locks the row, checks the
 * caller's `ETag` (version and status), changes the row, writes its revision and its audit row.
 * The content workflow's rules stay in the database (`content_workflow_guard()`, the publish
 * snapshot `content_snapshot()`); a refusal there is mapped to a problem, never retried.
 */

export type Row = Record<string, unknown>;

export type StoreResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code:
        | 'not_found'
        | 'precondition_failed'
        | 'illegal_state'
        | 'permission'
        | 'validation'
        | 'duplicate';
      detail?: string;
      /** As `FieldErrorSchema` declares them (P-0631). */
      errors?: FieldError[];
    };

/** The fields an editor may set on a page, and on a block. */
export const PAGE_FIELDS = [
  'slug',
  'page_type',
  'template',
  'parent_id',
  'nav_visibility',
  'title',
  'seo_title',
  'seo_description',
  'og_image_id',
  'canonical_override',
  'noindex',
  'breadcrumb_label',
  'legal_kind',
  'campaign_code',
  'ref_code',
  'default_store_behaviour',
  'expires_at',
  'translation_group_id',
  'fallback_to_en',
] as const;
export const BLOCK_FIELDS = [
  'name',
  'reusable',
  'content',
  'translation_group_id',
  'fallback_to_en',
] as const;

/** The A29 collections' editable fields (MOD-15-API-06a, P-0854); `kind` of a press item is set once. */
export const FAQ_FIELDS = [
  'question',
  'answer_md',
  'topics',
  'sort',
  'source_rule',
  'translation_group_id',
  'fallback_to_en',
] as const;
export const PRESS_FIELDS = [
  'title',
  'outlet',
  'url',
  'summary',
  'body_md',
  'file_id',
  'logo_id',
  'logo_permission',
  'attachment_ids',
  'published_on',
  'slug',
  'seo',
] as const;
export const ARTICLE_FIELDS = [
  'slug',
  'title',
  'excerpt',
  'category_id',
  'tags',
  'author_id',
  'hero_image_id',
  'body',
  'reading_time_min',
  'related_ids',
  'seo',
  'medical_or_legal_review',
  'is_featured',
  'translation_group_id',
  'fallback_to_en',
] as const;

/**
 * Stories, careers and investors' editable fields (MOD-15-API-06b, P-0855). A story's consent
 * columns are the couple's (set by the consent flow, withdrawn by its own route); an investor
 * document's `kind` is set once and its `finance_signoff_by` by its own route.
 */
export const STORY_FIELDS = [
  'slug',
  'title',
  'body_md',
  'image_id',
  'couple_display_names',
  'city',
  'met_year',
  'pull_quote',
  'photo_ids',
  'tags',
  'seo',
  'translation_group_id',
  'fallback_to_en',
] as const;
export const JOB_FIELDS = [
  'slug',
  'title',
  'team',
  'location',
  'employment_type',
  'remote_policy',
  'description_md',
  'summary',
  'responsibilities',
  'requirements',
  'nice_to_have',
  'benefits',
  'hiring_process',
  'salary_min',
  'salary_max',
  'salary_currency',
  'salary_period',
  'city',
  'country',
  'applicant_countries',
  'apply_method',
  'external_url',
  'hiring_manager_email',
  'apply_email',
  'closes_at',
  'seo',
] as const;
export const INVESTOR_FIELDS = [
  'visibility',
  'title',
  'summary',
  'doc_date',
  'body_md',
  'file_id',
  'attachment_ids',
  'legal_review_ref',
  'slug',
  'seo',
] as const;

const FIELDS: Record<ContentTable, readonly string[]> = {
  site_pages: PAGE_FIELDS,
  site_blocks: BLOCK_FIELDS,
  faqs: FAQ_FIELDS,
  press_items: PRESS_FIELDS,
  journal_articles: ARTICLE_FIELDS,
  stories: STORY_FIELDS,
  careers_jobs: JOB_FIELDS,
  investor_documents: INVESTOR_FIELDS,
};
/** The audit verb of each table (`cms.page.*`, `cms.block.*`, `cms.faq.*` …). */
export const NOUN: Record<
  ContentTable,
  'page' | 'block' | 'faq' | 'press' | 'article' | 'story' | 'job' | 'investor_document'
> = {
  site_pages: 'page',
  site_blocks: 'block',
  faqs: 'faq',
  press_items: 'press',
  journal_articles: 'article',
  stories: 'story',
  careers_jobs: 'job',
  investor_documents: 'investor_document',
};

/** A Postgres array literal of plain values, each quoted (`{"a","b"}`). */
const pgArray = (value: unknown): string =>
  `{${(Array.isArray(value) ? value : [])
    .map((item) => `"${String(item).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`)
    .join(',')}}`;

/** A jsonb value, or SQL NULL for null (a CHECK such as `jsonb_typeof(x) = 'array'` wants NULL). */
const jsonbOrNull = (value: unknown): SQL =>
  value === null || value === undefined ? sql`NULL::jsonb` : sql`${JSON.stringify(value)}::jsonb`;

/** Columns cast on write. */
const CASTS: Record<string, (value: unknown) => SQL> = {
  content: (value) => sql`${JSON.stringify(value)}::jsonb`,
  legal_kind: (value) => sql`${value}::legal_doc_kind_t`,
  // A29 collections (P-0854).
  body: (value) => sql`${JSON.stringify(value)}::jsonb`,
  seo: (value) => sql`${JSON.stringify(value)}::jsonb`,
  topics: (value) => sql`${pgArray(value)}::text[]`,
  tags: (value) => sql`${pgArray(value)}::text[]`,
  attachment_ids: (value) => sql`${pgArray(value)}::uuid[]`,
  related_ids: (value) => sql`${pgArray(value)}::uuid[]`,
  published_on: (value) => sql`${value}::date`,
  link_checked_at: (value) => sql`${value}::timestamptz`,
  // Stories, careers and investors (P-0855).
  photo_ids: (value) => sql`${pgArray(value)}::uuid[]`,
  applicant_countries: (value) => sql`${pgArray(value)}::iso_country[]`,
  responsibilities: jsonbOrNull,
  requirements: jsonbOrNull,
  nice_to_have: jsonbOrNull,
  benefits: jsonbOrNull,
  hiring_process: jsonbOrNull,
  closes_at: (value) => sql`${value}::timestamptz`,
  doc_date: (value) => sql`${value}::date`,
};

/**
 * A list's type filter, by table: the page template, the kind, an FAQ topic, a category, a
 * story's city, a job's team.
 */
const typeFilter = (table: ContentTable, value: string): SQL => {
  if (table === 'site_pages') return sql`template = ${value}`;
  if (table === 'faqs') return sql`${value} = ANY(topics)`;
  if (table === 'journal_articles') return sql`category_id = ${Number(value)}`;
  if (table === 'stories') return sql`city = ${value}`;
  if (table === 'careers_jobs') return sql`team = ${value}`;
  return sql`kind = ${value}`;
};

/**
 * The CMS columns that hold an instant, listed on purpose (#562): a field that only ends in `_at`
 * is never touched, and a new time column is added here knowingly. Raw `SELECT *` reads give
 * these back as Postgres text, not `Date`, so each is turned into ISO 8601 for the contract.
 */
export const CMS_TIME_COLUMNS: ReadonlySet<string> = new Set([
  'created_at',
  'updated_at',
  'submitted_at',
  'approved_at',
  'published_at',
  'publish_at',
  'unpublish_at',
  'archived_at',
  'native_reviewed_at',
  'expires_at',
  'visible_from',
  'visible_until',
  // A press item's last link check (P-0854).
  'link_checked_at',
  // A story's consent and a partner's confirmation, a job's closing time (P-0855).
  'both_consented_at',
  'withdrawn_at',
  'confirmed_at',
  'closes_at',
]);

/** Postgres `timestamptz` text (`2026-12-16 12:00:00.1+00`): date, time, fraction, offset. */
const PG_INSTANT =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)([+-]\d{2})(?::?(\d{2}))?$/;

/** An instant as ISO 8601: a `Date`, or Postgres `timestamptz` text; anything else throws. */
export const isoInstant = (value: unknown): string => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string') {
    const match = PG_INSTANT.exec(value);
    if (match) {
      const [, day, time, hours, minutes] = match;
      const parsed = new Date(`${day}T${time}${hours}:${minutes ?? '00'}`);
      if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    }
  }
  throw new Error(`not an instant: ${typeof value === 'string' ? value : typeof value}`);
};

/**
 * A list cursor's instant at the column's full precision (#562 review): Postgres text as read
 * (microseconds), or a `Date` as ISO (it holds no more). `(updated_at, id) < cursor` then skips no
 * row that shares the boundary row's time.
 */
export const cursorInstant = (value: unknown): string => {
  if (typeof value === 'string' && PG_INSTANT.test(value)) return value;
  return isoInstant(value);
};

/** `Date#toISOString()` output. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** An instant a cursor may carry: Postgres timestamptz text or ISO 8601 with an offset. */
export const isCursorInstant = (text: string): boolean => {
  if (ISO_UTC.test(text)) return !Number.isNaN(new Date(text).getTime());
  if (!PG_INSTANT.test(text)) return false;
  try {
    isoInstant(text);
    return true;
  } catch {
    return false;
  }
};

/** The listed time columns as ISO (null kept); every other field as read. */
const withIsoTimes = (row: Row): Row =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      CMS_TIME_COLUMNS.has(key) && value !== null && value !== undefined
        ? isoInstant(value)
        : value,
    ]),
  );

/** A row as the API returns it: ISO times, and its `ETag` token. */
export const serialise = (row: Row): Row => ({
  ...withIsoTimes(row),
  etag: contentToken(row as { version: number; status: string }),
});

const tableSql = (table: ContentTable) => sql.identifier(table);
const valueSql = (column: string, value: unknown): SQL => {
  const cast = CASTS[column];
  return cast ? cast(value) : sql`${value}`;
};

/** Locks a content row; null when there is none. */
const lockRow = async (tx: Tx, table: ContentTable, id: string): Promise<Row | null> => {
  const rows = (await tx.execute(
    sql`SELECT * FROM ${tableSql(table)} WHERE id = ${id}::uuid FOR UPDATE`,
  )) as unknown as Row[];
  return rows[0] ?? null;
};

const readRow = async (tx: Tx | Database['db'], table: ContentTable, id: string) => {
  const rows = (await tx.execute(
    sql`SELECT * FROM ${tableSql(table)} WHERE id = ${id}::uuid`,
  )) as unknown as Row[];
  return rows[0] ?? null;
};

/** The sections of a page, in position order. */
const sectionsOf = async (tx: Tx | Database['db'], pageId: string): Promise<Row[]> =>
  (await tx.execute(sql`
    SELECT id, position, block_id, inline_content, is_visible, surface, anchor_id,
           visible_locales, visible_from, visible_until
      FROM site_page_sections WHERE page_id = ${pageId}::uuid ORDER BY position`)) as unknown as Row[];

/** Writes a revision with the next number of its entity. */
const writeRevision = async (
  tx: Tx,
  table: ContentTable,
  id: string,
  kind: 'save' | 'submit' | 'approve' | 'unpublish' | 'restore',
  status: ContentStatus,
  data: Row,
  adminId: string | undefined,
  comment?: string,
) => {
  await tx.execute(sql`
    INSERT INTO content_revisions (entity_type, entity_id, version, kind, status, data, comment, created_by)
    SELECT ${table}, ${id}, coalesce(max(r.version), 0) + 1, ${kind}, ${status}::content_status_t,
           ${JSON.stringify(data)}::jsonb, ${comment ?? null}, ${adminId ?? null}::uuid
      FROM content_revisions r WHERE r.entity_type = ${table} AND r.entity_id = ${id}`);
};

/** The fields of a row that an editor may set (what a revision keeps and a restore copies back). */
const editable = (table: ContentTable, row: Row): Row =>
  Object.fromEntries(FIELDS[table].filter((f) => f in row).map((f) => [f, row[f]]));

/** Before and after of the fields that changed, for the audit row. */
const diff = (before: Row, after: Row) => {
  const changed = Object.keys(after).filter(
    (key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null),
  );
  return {
    before: Object.fromEntries(changed.map((key) => [key, before[key] ?? null])),
    after: Object.fromEntries(changed.map((key) => [key, after[key] ?? null])),
  };
};

/** Fields of the content tables that hold no personal data, audited as they are. */
const PLAIN = [
  ...PAGE_FIELDS,
  // A29 collections (P-0854): the short fields; text bodies (`answer_md`, `body_md`, `body`) stay out.
  'question',
  'topics',
  'sort',
  'source_rule',
  'outlet',
  'url',
  'file_id',
  'logo_id',
  'logo_permission',
  'attachment_ids',
  'published_on',
  'seo',
  'link_status',
  'link_checked_at',
  'outcome',
  'excerpt',
  'category_id',
  'tags',
  'author_id',
  'hero_image_id',
  'reading_time_min',
  'related_ids',
  'medical_or_legal_review',
  'reviewer_id',
  'is_featured',
  // Stories, careers and investors (P-0855): ids, flags and the job's terms. A story's text,
  // names and city, a job's description and its staff email addresses stay out.
  'image_id',
  'photo_ids',
  'consent_status',
  'approved_text_version',
  'employment_type',
  'remote_policy',
  'salary_min',
  'salary_max',
  'salary_currency',
  'salary_period',
  'country',
  'applicant_countries',
  'apply_method',
  'external_url',
  'closes_at',
  'visibility',
  'doc_date',
  'legal_review_ref',
  'finance_signoff_by',
  'status',
  'version',
  'kind',
  'key',
  'locale',
  'sections',
  'publish_at',
];

/** The admin making the change (an admin context always has one). */
const adminOf = (context: AuditContext): string | undefined =>
  context.actorKind === 'admin' ? context.adminId : undefined;

class Refused extends Error {
  constructor(readonly result: Extract<StoreResult<never>, { ok: false }>) {
    super(result.code);
  }
}
const refuse = (result: Extract<StoreResult<never>, { ok: false }>): never => {
  throw new Refused(result);
};

export interface CmsStore {
  list(table: ContentTable, query: ListQuery): Promise<{ items: Row[]; nextCursor: string | null }>;
  get(table: ContentTable, id: string): Promise<Row | null>;
  create(context: AuditContext, table: ContentTable, input: Row): Promise<StoreResult<Row>>;
  patch(
    context: AuditContext,
    table: ContentTable,
    id: string,
    token: string,
    fields: Row,
  ): Promise<StoreResult<Row>>;
  sections(pageId: string): Promise<{ page: Row; sections: Row[] } | null>;
  putSections(
    context: AuditContext,
    pageId: string,
    token: string,
    sections: SectionInput[],
  ): Promise<StoreResult<{ page: Row; sections: Row[] }>>;
  step(
    context: AuditContext,
    table: ContentTable,
    id: string,
    token: string,
    step: CmsWorkflowStep,
    options: { comment?: string; publishAt?: string },
  ): Promise<StoreResult<Row>>;
  nativeReview(
    context: AuditContext,
    table: ContentTable,
    id: string,
    token: string,
  ): Promise<StoreResult<Row>>;
  revisions(table: ContentTable, id: string): Promise<Row[] | null>;
  restore(
    context: AuditContext,
    table: ContentTable,
    id: string,
    token: string,
    revisionId: string,
  ): Promise<StoreResult<Row>>;
  deleteBlock(context: AuditContext, id: string, token: string): Promise<StoreResult<null>>;
  /**
   * Stores a press coverage item's link check (rule 16; P-0854): the status and the time, for the
   * URL that was checked. The version and status do not change.
   */
  recordLinkCheck(
    context: AuditContext,
    id: string,
    token: string,
    check: { url: string; status: number; outcome: string },
  ): Promise<StoreResult<Row>>;
  /** A story's partner confirmations, without any email (P-0855); null when there is no story. */
  storyConsents(id: string): Promise<Row[] | null>;
  /**
   * Withdraws a story's consent for good (P-0855): a published or scheduled story is archived, so
   * the website stops serving it (rule 8).
   */
  withdrawStory(context: AuditContext, id: string, token: string): Promise<StoreResult<Row>>;
  /**
   * Records the caller's finance sign-off of an investor document's figures (rule 17, Q5; P-0855).
   * The version and status do not change.
   */
  financeSignoff(context: AuditContext, id: string, token: string): Promise<StoreResult<Row>>;
}

export interface ListQuery {
  limit: number;
  after?: { updatedAt: string; id: string };
  status?: string;
  locale?: string;
  /** `template` for pages, `kind` for blocks and press, a topic for FAQs, a category id. */
  type?: string;
}

export interface SectionInput {
  block_id?: string | null;
  inline_content?: { kind: string; content: Record<string, unknown> } | null;
  is_visible: boolean;
  surface: string;
  anchor_id?: string | null;
  visible_locales?: string[] | null;
  visible_from?: string | null;
  visible_until?: string | null;
}

/** Runs an audited write; a refusal (ours or the database's) comes back as a result. */
const run = async <T>(
  database: Database,
  context: AuditContext,
  fn: (tx: Tx, audit: AuditFn) => Promise<T>,
): Promise<StoreResult<T>> => {
  try {
    return { ok: true, value: await withAuditedAdminTx(database, context, fn) };
  } catch (error) {
    if (error instanceof Refused) return error.result;
    const mapped = mapDatabaseRefusal(error);
    if (mapped) return { ok: false, code: mapped.code, detail: mapped.detail };
    throw error;
  }
};

/** Locks the row and checks the caller's `ETag`. */
const lockCurrent = async (tx: Tx, table: ContentTable, id: string, token: string) => {
  const row = (await lockRow(tx, table, id)) ?? refuse({ ok: false, code: 'not_found' });
  if (contentToken(row as { version: number; status: string }) !== token) {
    refuse({
      ok: false,
      code: 'precondition_failed',
      detail: 'The resource changed since it was read.',
    });
  }
  return row;
};

/** The sections of a page with the kind each shows, for rule 5. */
const sectionsForCheck = async (
  tx: Tx,
  sections: readonly {
    block_id?: string | null;
    inline_content?: { kind: string; content: unknown } | null;
    surface: string;
  }[],
): Promise<SectionForCheck[]> => {
  const ids = sections.flatMap((s) => (s.block_id ? [s.block_id] : []));
  const kinds = new Map<string, string>();
  if (ids.length > 0) {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, kind FROM site_blocks
       WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`)) as unknown as {
      id: string;
      kind: string;
    }[];
    for (const row of rows) kinds.set(row.id, row.kind);
  }
  return sections.map((s) =>
    s.block_id
      ? { surface: s.surface, kind: kinds.get(s.block_id) ?? null }
      : { surface: s.surface, kind: s.inline_content!.kind, inline: s.inline_content!.content },
  );
};

/** The content of a row checked again before it publishes (rules 4, 5). */
/** A uuid in a content value (a media reference, among others). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuidsIn = (value: unknown, out: Set<string> = new Set()): Set<string> => {
  if (typeof value === 'string' && UUID.test(value)) out.add(value);
  else if (Array.isArray(value)) for (const v of value) uuidsIn(v, out);
  else if (value && typeof value === 'object')
    for (const v of Object.values(value)) uuidsIn(v, out);
  return out;
};

/** A remote_config value read as a number, or its fallback [SQL] `config_int`. */
const configNumber = async (tx: Tx, key: string, fallback: number): Promise<number> => {
  const rows = (await tx.execute(
    sql`SELECT value FROM remote_config WHERE key = ${key}`,
  )) as unknown as { value: unknown }[];
  const value = Number(rows[0]?.value);
  return Number.isFinite(value) ? value : fallback;
};

/** A timestamp from a raw query (a Date or its text, by driver setting) as a Date, or null. */
const dateOrNull = (value: unknown): Date | null =>
  value === null || value === undefined ? null : new Date(value as string | Date);

/** The facts the publish validator needs about a row (MOD-15-API-03, rules 3–13, 16). */
export const publishFacts = async (
  tx: Tx,
  table: ContentTable,
  row: Row,
): Promise<PublishFacts> => {
  let sections: SectionFacts[] | undefined;
  if (table === 'site_pages') {
    const rows = (await tx.execute(sql`
      SELECT s.inline_content, s.surface, b.kind, b.content, (b.live_revision_id IS NOT NULL) AS live,
             (s.block_id IS NOT NULL) AS referenced, (b.id IS NOT NULL) AS found
        FROM site_page_sections s LEFT JOIN site_blocks b ON b.id = s.block_id
       WHERE s.page_id = ${String(row.id)}::uuid ORDER BY s.position`)) as unknown as {
      inline_content: { kind: string; content: unknown } | null;
      surface: string;
      kind: string | null;
      content: unknown;
      live: boolean;
      referenced: boolean;
      found: boolean;
    }[];
    sections = rows.map((s) =>
      s.referenced
        ? {
            surface: s.surface,
            kind: s.found ? s.kind : null,
            content: s.content,
            blockLive: s.found ? s.live : false,
          }
        : {
            surface: s.surface,
            kind: s.inline_content!.kind,
            content: s.inline_content!.content,
            blockLive: null,
          },
    );
  }
  const ids = uuidsIn(
    table === 'site_blocks'
      ? row.content
      : table === 'journal_articles'
        ? row.body
        : (sections ?? []).map((s) => s.content),
  );
  if (typeof row.og_image_id === 'string') ids.add(row.og_image_id);
  // The A29 collections' own media columns (P-0854; a story's image, P-0855).
  for (const column of ['hero_image_id', 'file_id', 'logo_id', 'image_id']) {
    if (typeof row[column] === 'string') ids.add(row[column]);
  }
  for (const id of Array.isArray(row.photo_ids) ? row.photo_ids : []) {
    if (typeof id === 'string') ids.add(id);
  }
  for (const id of Array.isArray(row.attachment_ids) ? row.attachment_ids : []) {
    if (typeof id === 'string') ids.add(id);
  }
  const seoImage = ((row.seo ?? {}) as Record<string, unknown>).og_image;
  if (typeof seoImage === 'string') ids.add(seoImage);
  // A journal article's author's photo (P-0854): a person, so rule 6 wants its consent.
  let authorPhotoId: string | null = null;
  if (table === 'journal_articles' && typeof row.author_id === 'string') {
    const author = (await tx.execute(sql`
      SELECT photo_id::text AS photo_id FROM journal_authors
       WHERE id = ${row.author_id}::uuid`)) as unknown as { photo_id: string | null }[];
    authorPhotoId = author[0]?.photo_id ?? null;
    if (authorPhotoId) ids.add(authorPhotoId);
  }
  const media = new Map<string, MediaFacts>();
  if (ids.size > 0) {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, kind, decorative, alt_text_key, consent_ref, is_real_member_or_model,
             expires_at, archived_at, status, licence, internal_only,
             source_story_id::text AS source_story_id,
             processed_at IS NOT NULL AS processed,
             jsonb_array_length(renditions) > 0 AS sanitised
        FROM media_library WHERE id = ANY(${`{${[...ids].join(',')}}`}::uuid[])`)) as unknown as Row[];
    for (const m of rows) {
      media.set(String(m.id), {
        id: String(m.id),
        kind: String(m.kind),
        decorative: m.decorative === true,
        altTextKey: (m.alt_text_key as string | null) ?? null,
        consentRef: (m.consent_ref as string | null) ?? null,
        isRealMemberOrModel: m.is_real_member_or_model === true,
        expiresAt: dateOrNull(m.expires_at),
        archivedAt: dateOrNull(m.archived_at),
        ready: m.status === 'ready',
        processed: m.processed === true,
        sanitised: m.sanitised === true,
        licence: String(m.licence),
        internalOnly: m.internal_only === true,
        sourceStoryId: (m.source_story_id as string | null) ?? null,
      });
    }
  }
  const approver = (await tx.execute(sql`
    SELECT coalesce(bool_or(permission_key = 'content.review_legal'), false) AS legal,
           coalesce(bool_or(permission_key = 'content.review_safety'), false) AS safety
      FROM v_admin_effective_permissions
     WHERE admin_id = ${(row.approved_by as string | null) ?? null}::uuid AND scope_kind = 'global'`)) as unknown as {
    legal: boolean;
    safety: boolean;
  }[];
  // A journal article (P-0854): its category's safety review (rule 9).
  let factsRow = row;
  if (table === 'journal_articles') {
    const category = (await tx.execute(sql`
      SELECT requires_ts_review FROM journal_categories
       WHERE id = ${Number(row.category_id)}`)) as unknown as { requires_ts_review: boolean }[];
    factsRow = { ...row, requires_ts_review: category[0]?.requires_ts_review === true };
  }
  // The offers kill switch is a feature flag (OD-01), not a config key.
  const offers = (await tx.execute(
    sql`SELECT enabled FROM feature_flags WHERE key = 'offers.enabled'`,
  )) as unknown as { enabled: boolean }[];
  let enFallbackPublished = false;
  if (row.fallback_to_en === true && row.translation_group_id) {
    const en = (await tx.execute(sql`
      SELECT 1 FROM ${tableSql(table)}
       WHERE translation_group_id = ${String(row.translation_group_id)}::uuid AND locale = 'en'
         AND live_revision_id IS NOT NULL LIMIT 1`)) as unknown as unknown[];
    enFallbackPublished = en.length > 0;
  }
  // A story's partner confirmations (rule 8; P-0855).
  let storyConsents: StoryConsentFacts[] | undefined;
  if (table === 'stories') {
    const partners = (await tx.execute(sql`
      SELECT partner_no, confirmed_at, text_approved_version, withdrawn_at FROM story_consents
       WHERE story_id = ${String(row.id)}::uuid ORDER BY partner_no`)) as unknown as Row[];
    storyConsents = partners.map((p) => ({
      partnerNo: Number(p.partner_no),
      confirmedAt: dateOrNull(p.confirmed_at),
      textApprovedVersion:
        p.text_approved_version === null ? null : Number(p.text_approved_version),
      withdrawnAt: dateOrNull(p.withdrawn_at),
    }));
  }
  const prices = (await tx.execute(sql`
    SELECT DISTINCT amount_usd_cents AS cents FROM v_public_plan_prices`)) as unknown as {
    cents: number;
  }[];
  return {
    table,
    row: factsRow,
    ...(sections ? { sections } : {}),
    media,
    approver: { legal: approver[0]?.legal === true, safety: approver[0]?.safety === true },
    offersEnabled: offers[0]?.enabled === true,
    enFallbackPublished,
    pricesUsdCents: [0, ...prices.map((p) => Number(p.cents))],
    caps: {
      basic: await configNumber(tx, 'discovery.daily_cap.basic', 25),
      verifiedFree: await configNumber(tx, 'discovery.daily_cap.verified_free', 50),
      introHours: await configNumber(tx, 'intro.window_hours', 24),
    },
    now: new Date(),
    linkCheckMaxAgeDays: await configNumber(tx, 'cms.press.link_check_max_age_days', 7),
    authorPhotoId,
    ...(storyConsents ? { storyConsents } : {}),
  };
};

const updateSet = (fields: Row): SQL =>
  sql.join(
    Object.entries(fields).map(
      ([column, value]) => sql`${sql.identifier(column)} = ${valueSql(column, value)}`,
    ),
    sql`, `,
  );

/**
 * One published featured article per locale (`uq_journal_featured`; P-0854, Q6): featuring an
 * article while another published one of its locale is featured is 409 `duplicate`. Publishing a
 * second meets the index itself, mapped the same way.
 */
const refuseSecondFeatured = async (
  tx: Tx,
  table: ContentTable,
  id: string | null,
  merged: Row,
): Promise<void> => {
  if (table !== 'journal_articles' || merged.is_featured !== true) return;
  const others = (await tx.execute(sql`
    SELECT 1 FROM journal_articles
     WHERE is_featured AND status = 'published' AND locale = ${String(merged.locale ?? 'en')}
       AND id IS DISTINCT FROM ${id}::uuid LIMIT 1`)) as unknown as unknown[];
  if (others.length > 0) {
    refuse({ ok: false, code: 'duplicate', detail: 'Another journal article is featured.' });
  }
};

/**
 * An edit's write, without its audit row: the new fields, a new version, back to draft where B2
 * says, and a save (or restore) revision. The caller writes the audit row (P-1187: a photo
 * promotion writes its own single row).
 */
export const writeEdit = async (
  tx: Tx,
  context: AuditContext,
  table: ContentTable,
  row: Row,
  fields: Row,
  options: { forceDraft?: boolean; revision: 'save' | 'restore'; extra?: Row } = {
    revision: 'save',
  },
): Promise<{ after: Row; status: ContentStatus }> => {
  const status = options.forceDraft ? 'draft' : statusAfterEdit(row.status as ContentStatus);
  const set: Row = {
    ...fields,
    // What the edit no longer keeps (a link check, a couple's text approval, a finance
    // sign-off), on a save and on a restore alike (P-0854, P-0855).
    ...clearedByEdit(table, row, fields),
    version: Number(row.version) + 1,
    updated_by: adminOf(context) ?? null,
    // A review of the old text does not cover the new one (rule 3); a table with no locale has
    // no review to clear (P-0854).
    ...(LOCALISED_TABLES.has(table) ? { native_reviewed_by: null, native_reviewed_at: null } : {}),
  };
  await tx.execute(
    sql`UPDATE ${tableSql(table)} SET ${updateSet(set)}, status = ${status}::content_status_t WHERE id = ${String(row.id)}::uuid`,
  );
  const after = (await readRow(tx, table, String(row.id)))!;
  await writeRevision(
    tx,
    table,
    String(row.id),
    options.revision,
    status,
    { ...editable(table, after), ...(options.extra ?? {}) },
    adminOf(context),
  );
  return { after, status };
};

/**
 * Locks a story and checks the caller's `ETag` (P-1187's photo routes): 404 without the story,
 * 412 when it changed since it was read.
 */
export const lockStory = async (tx: Tx, id: string, token: string): Promise<Row> => {
  try {
    return await lockCurrent(tx, 'stories', id, token);
  } catch (error) {
    if (error instanceof Refused) {
      throw new ProblemError(error.result.code, {
        ...(error.result.detail ? { detail: error.result.detail } : {}),
      });
    }
    throw error;
  }
};

/**
 * Rule b (P-1187, TRX-961): a story's photo_ids name only items promoted for that story
 * (`media_library.source_story_id`, migration 0344) through `POST /cms/stories/{id}/photos`.
 * Each other id is an issue on its own path; `storyId` null (a story being created) refuses all.
 */
export const foreignPhotoIssues = async (tx: Tx, storyId: string | null, photoIds: unknown) => {
  const ids = (Array.isArray(photoIds) ? photoIds : []).filter(
    (id): id is string => typeof id === 'string',
  );
  if (ids.length === 0) return [];
  const promoted = new Set(
    (
      (await tx.execute(sql`
        SELECT id::text AS id FROM media_library
         WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])
           AND source_story_id = ${storyId}::uuid`)) as unknown as { id: string }[]
    ).map((r) => r.id),
  );
  return ids.flatMap((id, i) =>
    promoted.has(id)
      ? []
      : [
          contentIssue(
            `photo_ids.${i}`,
            'photo_not_promoted',
            "Not a photo promoted from this story's share (POST /cms/stories/{id}/photos)",
          ),
        ],
  );
};

/** Rule b as a refusal (422, each foreign id on its own path). */
const refuseForeignPhotos = async (tx: Tx, storyId: string | null, photoIds: unknown) => {
  const issues = await foreignPhotoIssues(tx, storyId, photoIds);
  if (issues.length > 0) refuse({ ok: false, code: 'validation', errors: fieldErrorsOf(issues) });
};

export const postgresCmsStore = (database: Database): CmsStore => {
  const db = database.db;

  /** An edit: the new fields, a new version, back to draft where B2 says, a save revision. */
  const applyEdit = async (
    tx: Tx,
    audit: AuditFn,
    context: AuditContext,
    table: ContentTable,
    row: Row,
    fields: Row,
    options: { forceDraft?: boolean; revision: 'save' | 'restore'; extra?: Row } = {
      revision: 'save',
    },
  ): Promise<Row> => {
    const { after, status } = await writeEdit(tx, context, table, row, fields, options);
    const change = diff(row, { ...fields, status, version: after.version });
    await audit({
      action:
        options.revision === 'restore' ? `cms.${NOUN[table]}.restore` : `cms.${NOUN[table]}.update`,
      targetType: table,
      targetId: String(row.id),
      ...change,
      plain: PLAIN,
    });
    return after;
  };

  return {
    async list(table, query) {
      const filters: SQL[] = [sql`true`];
      if (query.status) filters.push(sql`status = ${query.status}::content_status_t`);
      if (query.locale && LOCALISED_TABLES.has(table)) filters.push(sql`locale = ${query.locale}`);
      if (query.type) filters.push(typeFilter(table, query.type));
      if (query.after) {
        filters.push(
          sql`(updated_at, id) < (${query.after.updatedAt}::timestamptz, ${query.after.id}::uuid)`,
        );
      }
      const rows = (await db.execute(sql`
        SELECT * FROM ${tableSql(table)} WHERE ${sql.join(filters, sql` AND `)}
         ORDER BY updated_at DESC, id DESC LIMIT ${query.limit + 1}`)) as unknown as Row[];
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const nextCursor =
        rows.length > query.limit && last
          ? Buffer.from(
              JSON.stringify({
                l: table,
                v: [cursorInstant(last.updated_at), String(last.id)],
              }),
            ).toString('base64url')
          : null;
      return { items: page.map(serialise), nextCursor };
    },

    async get(table, id) {
      const row = await readRow(db, table, id);
      return row ? serialise(row) : null;
    },

    create: (context, table, input) =>
      run(database, context, async (tx, audit) => {
        if (table === 'site_blocks') {
          const issues = blockIssues(String(input.kind), input.content);
          if (issues.length > 0)
            refuse({ ok: false, code: 'validation', errors: fieldErrorsOf(issues) });
        }
        const issues = collectionIssues(table, input, input);
        if (issues.length > 0)
          refuse({ ok: false, code: 'validation', errors: fieldErrorsOf(issues) });
        // Rule b (P-1187): a new story has no promoted photos yet.
        if (table === 'stories') await refuseForeignPhotos(tx, null, input.photo_ids);
        await refuseSecondFeatured(tx, table, null, input);
        const columns = Object.keys(input);
        const rows = (await tx.execute(sql`
          INSERT INTO ${tableSql(table)} (${sql.join(
            columns.map((c) => sql.identifier(c)),
            sql`, `,
          )}, updated_by)
          VALUES (${sql.join(
            columns.map((c) => valueSql(c, input[c])),
            sql`, `,
          )}, ${adminOf(context) ?? null}::uuid)
          RETURNING *`)) as unknown as Row[];
        const row = rows[0]!;
        await writeRevision(
          tx,
          table,
          String(row.id),
          'save',
          'draft',
          editable(table, row),
          adminOf(context),
        );
        await audit({
          action: `cms.${NOUN[table]}.create`,
          targetType: table,
          targetId: String(row.id),
          after: { ...input, status: 'draft', version: 1 },
          plain: PLAIN,
        });
        return serialise(row);
      }),

    patch: (context, table, id, token, fields) =>
      run(database, context, async (tx, audit) => {
        const row = await lockCurrent(tx, table, id, token);
        if (table === 'site_blocks' && fields.content !== undefined) {
          const issues = blockIssues(String(row.kind), fields.content);
          if (issues.length > 0)
            refuse({ ok: false, code: 'validation', errors: fieldErrorsOf(issues) });
        }
        const issues = collectionIssues(table, { ...row, ...fields }, fields);
        if (issues.length > 0)
          refuse({ ok: false, code: 'validation', errors: fieldErrorsOf(issues) });
        // Rule b (P-1187): photo_ids only names this story's promoted photos.
        if (table === 'stories' && 'photo_ids' in fields) {
          await refuseForeignPhotos(tx, id, fields.photo_ids);
        }
        if (fields.is_featured === true) {
          await refuseSecondFeatured(tx, table, id, { ...row, ...fields });
        }
        return serialise(await applyEdit(tx, audit, context, table, row, fields));
      }),

    async sections(pageId) {
      const page = await readRow(db, 'site_pages', pageId);
      if (!page) return null;
      return { page: serialise(page), sections: (await sectionsOf(db, pageId)).map(serialise2) };
    },

    putSections: (context, pageId, token, sections) =>
      run(database, context, async (tx, audit) => {
        const page = await lockCurrent(tx, 'site_pages', pageId, token);
        const issues = sectionIssues(await sectionsForCheck(tx, sections));
        if (issues.length > 0)
          refuse({ ok: false, code: 'validation', errors: fieldErrorsOf(issues) });
        await tx.execute(sql`DELETE FROM site_page_sections WHERE page_id = ${pageId}::uuid`);
        for (const [position, s] of sections.entries()) {
          await tx.execute(sql`
            INSERT INTO site_page_sections
              (page_id, position, block_id, inline_content, is_visible, surface, anchor_id,
               visible_locales, visible_from, visible_until)
            VALUES (${pageId}::uuid, ${position}, ${s.block_id ?? null}::uuid,
                    ${s.inline_content ? JSON.stringify(s.inline_content) : null}::jsonb,
                    ${s.is_visible}, ${s.surface}, ${s.anchor_id ?? null},
                    ${s.visible_locales ? `{${s.visible_locales.join(',')}}` : null}::app_locale[],
                    ${s.visible_from ?? null}::timestamptz, ${s.visible_until ?? null}::timestamptz)`);
        }
        const saved = await sectionsOf(tx, pageId);
        const after = await applyEdit(
          tx,
          audit,
          context,
          'site_pages',
          page,
          {},
          {
            revision: 'save',
            extra: { sections: saved.map(serialise2) },
          },
        );
        return { page: serialise(after), sections: saved.map(serialise2) };
      }),

    step: (context, table, id, token, step, options) =>
      run(database, context, async (tx, audit) => {
        const row = await lockCurrent(tx, table, id, token);
        const rule = STEPS[step];
        if (!rule.from.includes(row.status as ContentStatus)) {
          refuse({
            ok: false,
            code: 'illegal_state',
            detail: `${step} is not allowed from ${String(row.status)}`,
          });
        }
        // A job is scheduled only to publish before it closes (rule 12, Q4; P-0855).
        if (step === 'schedule' && table === 'careers_jobs') {
          const closes = row.closes_at ? new Date(row.closes_at as string | Date).getTime() : NaN;
          if (!(closes > new Date(options.publishAt!).getTime())) {
            refuse({
              ok: false,
              code: 'validation',
              errors: fieldErrorsOf([
                contentIssue(
                  'closes_at',
                  'job_closes_before_publish',
                  'The job closes before it would publish',
                ),
              ]),
            });
          }
        }
        if (step === 'publish') {
          const issues = validatePublish(await publishFacts(tx, table, row));
          if (issues.length > 0)
            refuse({ ok: false, code: 'validation', errors: fieldErrorsOf(issues) });
        }
        const set: SQL[] = [sql`status = ${rule.to}::content_status_t`];
        if (step === 'approve') set.push(sql`approved_by = ${adminOf(context) ?? null}::uuid`);
        // An article marked for a medical or legal review (P-0854, Q3): its approver must hold
        // content.review_legal, and becomes its reviewer.
        if (
          step === 'approve' &&
          table === 'journal_articles' &&
          row.medical_or_legal_review === true
        ) {
          const legal = (await tx.execute(sql`
            SELECT 1 FROM v_admin_effective_permissions
             WHERE admin_id = ${adminOf(context) ?? null}::uuid AND scope_kind = 'global'
               AND permission_key = 'content.review_legal' LIMIT 1`)) as unknown as unknown[];
          if (legal.length === 0) {
            refuse({
              ok: false,
              code: 'permission',
              detail: 'A medical or legal review needs a content.review_legal approver.',
            });
          }
          set.push(sql`reviewer_id = ${adminOf(context) ?? null}::uuid`);
        }
        if (step === 'publish') set.push(sql`published_by = ${adminOf(context) ?? null}::uuid`);
        if (step === 'schedule') set.push(sql`publish_at = ${options.publishAt!}::timestamptz`);
        if (step === 'return') set.push(sql`review_comment = ${options.comment ?? null}`);
        await tx.execute(
          sql`UPDATE ${tableSql(table)} SET ${sql.join(set, sql`, `)} WHERE id = ${id}::uuid`,
        );
        const after = (await readRow(tx, table, id))!;
        // P-0853 (TRX-627): a publish or an unpublish changes the live site; queue its build.
        if (step === 'publish' || step === 'unpublish') {
          await queuePublishRun(tx, {
            entityType: table,
            entityId: id,
            version: Number(after.version),
            trigger: step,
            startedBy: adminOf(context),
          });
        }
        if (rule.revision) {
          await writeRevision(
            tx,
            table,
            id,
            rule.revision,
            rule.to,
            editable(table, after),
            adminOf(context),
            options.comment,
          );
        }
        await audit({
          action: `cms.${NOUN[table]}.${step}`,
          targetType: table,
          targetId: id,
          before: { status: row.status },
          after: {
            status: after.status,
            ...(step === 'schedule' ? { publish_at: options.publishAt } : {}),
          },
          plain: PLAIN,
        });
        return serialise(after);
      }),

    nativeReview: (context, table, id, token) =>
      run(database, context, async (tx, audit) => {
        const row = await lockCurrent(tx, table, id, token);
        if (!LOCALISED_TABLES.has(table)) {
          refuse({ ok: false, code: 'validation', detail: 'This item has no locale to review.' });
        }
        if (row.locale === 'en') {
          refuse({
            ok: false,
            code: 'validation',
            detail: 'An en row needs no native-speaker review.',
          });
        }
        await tx.execute(sql`
          UPDATE ${tableSql(table)} SET native_reviewed_by = ${adminOf(context) ?? null}::uuid,
                 native_reviewed_at = now() WHERE id = ${id}::uuid`);
        await audit({
          action: `cms.${NOUN[table]}.native_review`,
          targetType: table,
          targetId: id,
          after: { locale: row.locale },
          plain: PLAIN,
        });
        return serialise((await readRow(tx, table, id))!);
      }),

    async revisions(table, id) {
      if (!(await readRow(db, table, id))) return null;
      const rows = (await db.execute(sql`
        SELECT id, version, kind, status, comment, created_by, created_at FROM content_revisions
         WHERE entity_type = ${table} AND entity_id = ${id} ORDER BY version DESC`)) as unknown as Row[];
      return rows.map(serialise2);
    },

    restore: (context, table, id, token, revisionId) =>
      run(database, context, async (tx, audit) => {
        const row = await lockCurrent(tx, table, id, token);
        const revisions = (await tx.execute(sql`
          SELECT data FROM content_revisions
           WHERE id = ${revisionId}::uuid AND entity_type = ${table} AND entity_id = ${id}`)) as unknown as {
          data: Row;
        }[];
        const data = revisions[0]?.data ?? refuse({ ok: false, code: 'not_found' });
        const fields = editable(table, data);
        if (table === 'site_blocks' && fields.content !== undefined) {
          const issues = blockIssues(String(row.kind), fields.content);
          if (issues.length > 0)
            refuse({ ok: false, code: 'validation', errors: fieldErrorsOf(issues) });
        }
        // Rule b (P-1187): a revision may name a photo since un-promoted (deleted).
        if (table === 'stories') await refuseForeignPhotos(tx, id, fields.photo_ids);
        const after = await applyEdit(tx, audit, context, table, row, fields, {
          forceDraft: true,
          revision: 'restore',
        });
        return serialise(after);
      }),

    deleteBlock: (context, id, token) =>
      run(database, context, async (tx, audit) => {
        const row = await lockCurrent(tx, 'site_blocks', id, token);
        const used = (await tx.execute(sql`
          SELECT count(*)::int AS n FROM site_page_sections WHERE block_id = ${id}::uuid`)) as unknown as {
          n: number;
        }[];
        if (used[0]!.n > 0)
          refuse({ ok: false, code: 'illegal_state', detail: 'The block is used on a page.' });
        await tx.execute(sql`DELETE FROM site_blocks WHERE id = ${id}::uuid`);
        await audit({
          action: 'cms.block.delete',
          targetType: 'site_blocks',
          targetId: id,
          before: { key: row.key, locale: row.locale, kind: row.kind },
          plain: PLAIN,
        });
        return null;
      }),

    recordLinkCheck: (context, id, token, check) =>
      run(database, context, async (tx, audit) => {
        const row = await lockCurrent(tx, 'press_items', id, token);
        // The URL changed while it was being checked: the answer is not this link's.
        if ((row.url ?? null) !== check.url) {
          refuse({
            ok: false,
            code: 'precondition_failed',
            detail: 'The link changed while it was checked.',
          });
        }
        await tx.execute(sql`
          UPDATE press_items SET link_status = ${check.status}, link_checked_at = now()
           WHERE id = ${id}::uuid`);
        const after = (await readRow(tx, 'press_items', id))!;
        await audit({
          action: 'cms.press.link_check',
          targetType: 'press_items',
          targetId: id,
          before: { link_status: row.link_status ?? null },
          after: { link_status: check.status, outcome: check.outcome },
          plain: PLAIN,
        });
        return serialise(after);
      }),

    async storyConsents(id) {
      if (!(await readRow(db, 'stories', id))) return null;
      const rows = (await db.execute(sql`
        SELECT id, partner_no, first_name, confirmed_at, text_approved_version, withdrawn_at,
               created_at
          FROM story_consents WHERE story_id = ${id}::uuid ORDER BY partner_no`)) as unknown as Row[];
      return rows.map(serialise2);
    },

    withdrawStory: (context, id, token) =>
      run(database, context, async (tx, audit) => {
        // The couple's consent covers every locale of their story (ruling on #851's hold, 23 Dec
        // 2026): every row of its translation group is withdrawn with it. The group's rows are
        // locked in id order, so two withdrawals in one group cannot deadlock.
        const [first] = (await tx.execute(sql`
          SELECT translation_group_id::text AS group_id FROM stories
           WHERE id = ${id}::uuid`)) as unknown as { group_id: string | null }[];
        if (!first) refuse({ ok: false, code: 'not_found' });
        const group = first!.group_id;
        const rows = (await tx.execute(sql`
          SELECT * FROM stories
           WHERE id = ${id}::uuid
              OR (${group}::uuid IS NOT NULL AND translation_group_id = ${group}::uuid)
           ORDER BY id FOR UPDATE`)) as unknown as Row[];
        const row = rows.find((r) => String(r.id) === id);
        if (
          !row ||
          contentToken(row as { version: number; status: string }) !== token ||
          ((row.translation_group_id as string | null) ?? null) !== group
        ) {
          refuse({
            ok: false,
            code: 'precondition_failed',
            detail: 'The resource changed since it was read.',
          });
        }
        if (row!.consent_status === 'withdrawn') {
          refuse({ ok: false, code: 'illegal_state', detail: 'The consent is already withdrawn.' });
        }
        for (const story of rows.filter((r) => r.consent_status !== 'withdrawn')) {
          const storyId = String(story.id);
          // Any row not archived is archived: a published one, and an edited one whose publish
          // snapshot is still served (B2), both go offline (the guard clears `live_revision_id`).
          const live = story.live_revision_id !== null && story.live_revision_id !== undefined;
          await tx.execute(sql`
            UPDATE stories SET consent_status = 'withdrawn', withdrawn_at = now(),
                   status = 'archived'
             WHERE id = ${storyId}::uuid`);
          // P-1054 (TRX-830, M10 stage 1): the couple's photos are archived with their consent,
          // as stories.withdraw does, so they are not exported, granted or reused. P-1187: a photo
          // promoted for the story counts even once dropped from photo_ids.
          await tx.execute(sql`
            UPDATE media_library m
               SET archived_at = now(), version = m.version + 1, updated_at = now()
              FROM stories s
             WHERE s.id = ${storyId}::uuid
               AND (m.id = s.image_id OR m.id = ANY (s.photo_ids) OR m.source_story_id = s.id)
               AND m.archived_at IS NULL`);
          const after = (await readRow(tx, 'stories', storyId))!;
          if (live) {
            await writeRevision(
              tx,
              'stories',
              storyId,
              'unpublish',
              'archived',
              editable('stories', after),
              adminOf(context),
            );
            await queuePublishRun(tx, {
              entityType: 'stories',
              entityId: storyId,
              version: Number(after.version),
              trigger: 'unpublish',
              startedBy: adminOf(context),
            });
          }
          await audit({
            action: 'cms.story.withdraw',
            targetType: 'stories',
            targetId: storyId,
            before: { consent_status: story.consent_status, status: story.status },
            after: { consent_status: 'withdrawn', status: after.status },
            plain: PLAIN,
          });
        }
        return serialise((await readRow(tx, 'stories', id))!);
      }),

    financeSignoff: (context, id, token) =>
      run(database, context, async (tx, audit) => {
        const row = await lockCurrent(tx, 'investor_documents', id, token);
        if (!(CMS_INVESTOR_FIGURE_KINDS as readonly string[]).includes(String(row.kind))) {
          refuse({
            ok: false,
            code: 'illegal_state',
            detail: 'Only a document with figures takes a finance sign-off.',
          });
        }
        if (row.status === 'archived') {
          refuse({ ok: false, code: 'illegal_state', detail: 'The document is archived.' });
        }
        await tx.execute(sql`
          UPDATE investor_documents SET finance_signoff_by = ${adminOf(context) ?? null}::uuid
           WHERE id = ${id}::uuid`);
        const after = (await readRow(tx, 'investor_documents', id))!;
        await audit({
          action: 'cms.investor_document.finance_signoff',
          targetType: 'investor_documents',
          targetId: id,
          before: { finance_signoff_by: row.finance_signoff_by ?? null },
          after: { finance_signoff_by: after.finance_signoff_by },
          plain: PLAIN,
        });
        return serialise(after);
      }),
  };
};

/** A section or revision row as the API returns it (no `ETag`). */
const serialise2 = withIsoTimes;
