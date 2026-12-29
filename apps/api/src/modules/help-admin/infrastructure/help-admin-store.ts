import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { asProblem } from './db-errors';

// The help centre for staff (MOD-14-API-04, P-0572; ADM A27; MOD-14 plan §4.1, rule 2; TRX-357;
// coordinator, 15 Dec 2026). Categories and articles are written in one admin transaction with
// their audit row. The article workflow is the database's (`content_workflow_guard()`,
// `content_snapshot()`, 0001): this store checks each rule first so the answer is a clear problem,
// moves `status`, and lets the triggers stamp the times and write the publish snapshot
// (`content_revisions`) that members read by `live_revision_id`; it never writes that table.
//
// * `updated_by` is the last editor: set by a create and by every edit, never by a workflow step,
//   so the two-person rule (approver and publisher are never the last editor) holds.
// * An edit raises `version` (the guard does not), sends a non-draft back to draft (the guard voids
//   the approval) and voids the native review, since the reviewed text changed.
// * `audience` (TRX-108; P-1201, TRX-975, 0345): member or staff. A27 writes and filters both;
//   `staffArticles` / `staffArticle` serve every signed-in admin the live staff articles, from their
//   live revision, only while the row and that revision are both `staff` (as 0345 serves members).

export const SAFETY_CATEGORY = 'safety';
export const REVIEW_PERMISSION = 'content.review';
export const SAFETY_REVIEW_PERMISSION = 'content.review_safety';

export interface HelpAdminActor {
  adminId: string;
  /** The permission the route required (for approve: the reviewer's, by category). */
  permission: string;
  context: AuditContext;
}

export interface HelpCategoryRow {
  id: number;
  key: string;
  title_key: string;
  icon: string;
  deep_link: string | null;
  sort: number;
  is_active: boolean;
  etag: string;
}

export interface CategoryInput {
  key?: string;
  title_key?: string;
  icon?: string;
  deep_link?: string | null;
  sort?: number;
  is_active?: boolean;
}

export type HelpAudience = 'member' | 'staff';

export type ContentStatus =
  'draft' | 'in_review' | 'approved' | 'scheduled' | 'published' | 'archived';

export interface HelpArticleSummaryRow {
  id: string;
  category_id: number;
  category_key: string;
  slug: string;
  locale: 'en' | 'pcm' | 'fr';
  title: string;
  audience: HelpAudience;
  status: ContentStatus;
  version: number;
  is_popular: boolean;
  view_count: number;
  helpful_yes: number;
  helpful_no: number;
  /** "No", then a support chat (GAP-MOD14-63): votes with helpful false and opened_chat true. */
  helpful_no_then_chat: number;
  live_revision_id: string | null;
  updated_by: string | null;
  updated_at: string;
}

export interface HelpArticleRow extends HelpArticleSummaryRow {
  summary: string | null;
  steps: unknown[];
  body_md: string | null;
  cta_label_key: string | null;
  cta_deep_link: string | null;
  related_ids: string[];
  applies_to_plans: ('free' | 'premium' | 'gold')[];
  platforms: ('ios' | 'android' | 'all')[];
  last_reviewed_at: string | null;
  created_by: string | null;
  submitted_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  native_reviewed_by: string | null;
  native_reviewed_at: string | null;
  published_by: string | null;
  published_at: string | null;
  archived_at: string | null;
  created_at: string;
}

export interface ArticleFields {
  category_key?: string;
  slug?: string;
  title?: string;
  summary?: string | null;
  steps?: string[];
  body_md?: string | null;
  cta_label_key?: string | null;
  cta_deep_link?: string | null;
  is_popular?: boolean;
  audience?: HelpAudience;
  related_ids?: string[];
  applies_to_plans?: ('free' | 'premium' | 'gold')[];
  platforms?: ('ios' | 'android' | 'all')[];
}

export interface ArticleCreate extends ArticleFields {
  category_key: string;
  slug: string;
  locale: 'en' | 'pcm' | 'fr';
  title: string;
}

export interface ArticleFilter {
  status?: ContentStatus;
  category?: string;
  locale?: 'en' | 'pcm' | 'fr';
  audience?: HelpAudience;
  /** After this position: `updated_at` in microseconds, then the id. */
  after?: { at: string; id: string };
}

/** A live staff article as every signed-in admin reads it (its live revision's text). */
export interface StaffHelpArticleSummary {
  id: string;
  slug: string;
  locale: 'en' | 'pcm' | 'fr';
  category_key: string;
  title: string;
  summary: string | null;
  last_reviewed_at: string | null;
}

export interface StaffHelpArticle extends StaffHelpArticleSummary {
  steps: unknown[];
  body_md: string | null;
}

export type WorkflowStep = 'submit' | 'native_review' | 'approve' | 'publish' | 'archive';

export interface AdminHelpStore {
  categories(): Promise<HelpCategoryRow[]>;
  createCategory(actor: HelpAdminActor, input: CategoryInput): Promise<HelpCategoryRow>;
  /** 404 unknown, 412 when `etag` is not the row's; no change writes nothing. */
  patchCategory(
    actor: HelpAdminActor,
    id: number,
    etag: string,
    change: CategoryInput,
  ): Promise<HelpCategoryRow>;
  /** At most `limit` + 1 rows, each with its `position` for the next page. */
  articles(
    filter: ArticleFilter,
    limit: number,
  ): Promise<(HelpArticleSummaryRow & { position: string })[]>;
  article(id: string): Promise<HelpArticleRow | null>;
  /** The article's category key, for the approve guard; null when there is no such article. */
  categoryKeyOf(id: string): Promise<string | null>;
  createArticle(actor: HelpAdminActor, input: ArticleCreate): Promise<HelpArticleRow>;
  patchArticle(
    actor: HelpAdminActor,
    id: string,
    version: string,
    change: ArticleFields,
  ): Promise<HelpArticleRow>;
  step(actor: HelpAdminActor, id: string, step: WorkflowStep): Promise<HelpArticleRow>;
  /** Every live staff article, by category order, then title. */
  staffArticles(): Promise<StaffHelpArticleSummary[]>;
  /** A live staff article; null for any other article or id. */
  staffArticle(id: string): Promise<StaffHelpArticle | null>;
}

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const micros = (column: SQL) => sql`((extract(epoch FROM ${column}) * 1000000)::bigint)::text`;
/** A PostgreSQL array literal of values already checked against a closed set or a UUID. */
const arrayLiteral = (values: readonly string[]) => `{${values.join(',')}}`;

const CATEGORY_COLUMNS = sql`
  c.id::int AS id, c.key, c.title_key, c.icon, c.deep_link, c.sort::int AS sort, c.is_active,
  md5(c::text) AS etag`;

const SUMMARY_COLUMNS = sql`
  a.id::text AS id, a.category_id::int AS category_id, c.key AS category_key, a.slug,
  a.locale::text AS locale, a.title, a.audience, a.status::text AS status, a.version, a.is_popular,
  a.view_count::float8 AS view_count, a.helpful_yes, a.helpful_no,
  (SELECT count(*) FROM help_article_votes v
    WHERE v.article_id = a.id AND NOT v.helpful AND v.opened_chat)::int AS helpful_no_then_chat,
  a.live_revision_id::text AS live_revision_id, a.updated_by::text AS updated_by,
  ${iso(sql`a.updated_at`)} AS updated_at`;

const ARTICLE_COLUMNS = sql`${SUMMARY_COLUMNS},
  a.summary, a.steps, a.body_md, a.cta_label_key, a.cta_deep_link,
  to_jsonb(a.related_ids) AS related_ids, to_jsonb(a.applies_to_plans) AS applies_to_plans,
  to_jsonb(a.platforms) AS platforms, ${iso(sql`a.last_reviewed_at`)} AS last_reviewed_at,
  a.created_by::text AS created_by, ${iso(sql`a.submitted_at`)} AS submitted_at,
  a.approved_by::text AS approved_by, ${iso(sql`a.approved_at`)} AS approved_at,
  a.native_reviewed_by::text AS native_reviewed_by,
  ${iso(sql`a.native_reviewed_at`)} AS native_reviewed_at,
  a.published_by::text AS published_by, ${iso(sql`a.published_at`)} AS published_at,
  ${iso(sql`a.archived_at`)} AS archived_at, ${iso(sql`a.created_at`)} AS created_at`;

type Exec = Pick<Tx, 'execute'>;

const categoryById = async (tx: Exec, id: number, lock = false) => {
  const [row] = (await tx.execute(sql`
    SELECT ${CATEGORY_COLUMNS} FROM help_categories c WHERE c.id = ${id}::smallint
    ${lock ? sql`FOR UPDATE` : sql``}`)) as unknown as HelpCategoryRow[];
  return row ?? null;
};

const articleById = async (tx: Exec, id: string, lock = false) => {
  const [row] = (await tx.execute(sql`
    SELECT ${ARTICLE_COLUMNS}
      FROM help_articles a JOIN help_categories c ON c.id = a.category_id
     WHERE a.id = ${id}::uuid ${lock ? sql`FOR UPDATE OF a` : sql``}`)) as unknown as HelpArticleRow[];
  return row ?? null;
};

const fieldError = (path: string, message: string) =>
  new ProblemError('validation', { errors: [{ path, code: 'not_allowed', message }] });

/** The category's id by key; 422 on `category_key` when there is none. */
const categoryIdOf = async (tx: Exec, key: string) => {
  const [row] = (await tx.execute(
    sql`SELECT id::int AS id FROM help_categories WHERE key = ${key}`,
  )) as unknown as { id: number }[];
  if (!row) throw fieldError('category_key', 'No such category');
  return row.id;
};

/** Related articles exist and are not the article itself. */
const checkRelated = async (tx: Exec, ids: readonly string[], self: string | null) => {
  if (ids.length === 0) return;
  if (self && ids.includes(self))
    throw fieldError('related_ids', 'An article cannot relate to itself');
  const [row] = (await tx.execute(sql`
    SELECT count(*)::int AS n FROM help_articles
     WHERE id = ANY(${arrayLiteral(ids)}::uuid[])`)) as unknown as { n: number }[];
  if ((row?.n ?? 0) !== new Set(ids).size) throw fieldError('related_ids', 'No such article');
};

const CATEGORY_FIELDS = ['key', 'title_key', 'icon', 'deep_link', 'sort', 'is_active'] as const;
const ARTICLE_FIELDS = [
  'category_key',
  'slug',
  'title',
  'summary',
  'steps',
  'body_md',
  'cta_label_key',
  'cta_deep_link',
  'is_popular',
  'audience',
  'related_ids',
  'applies_to_plans',
  'platforms',
] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The fields of `change` whose value differs from `current`. */
const changedFields = <K extends string>(
  keys: readonly K[],
  change: Partial<Record<K, unknown>>,
  current: object,
): K[] =>
  keys.filter(
    (k) => change[k] !== undefined && !same(change[k], (current as Record<string, unknown>)[k]),
  );

/** The SET assignments of an article's fields. */
const articleSets = (change: ArticleFields, categoryId: number | null): SQL[] => {
  const sets: SQL[] = [];
  if (categoryId !== null) sets.push(sql`category_id = ${categoryId}::smallint`);
  if (change.slug !== undefined) sets.push(sql`slug = ${change.slug}`);
  if (change.title !== undefined) sets.push(sql`title = ${change.title}`);
  if (change.summary !== undefined) sets.push(sql`summary = ${change.summary}`);
  if (change.steps !== undefined) sets.push(sql`steps = ${JSON.stringify(change.steps)}::jsonb`);
  if (change.body_md !== undefined) sets.push(sql`body_md = ${change.body_md}`);
  if (change.cta_label_key !== undefined) sets.push(sql`cta_label_key = ${change.cta_label_key}`);
  if (change.cta_deep_link !== undefined) sets.push(sql`cta_deep_link = ${change.cta_deep_link}`);
  if (change.is_popular !== undefined) sets.push(sql`is_popular = ${change.is_popular}`);
  if (change.audience !== undefined) sets.push(sql`audience = ${change.audience}`);
  if (change.related_ids !== undefined) {
    sets.push(sql`related_ids = ${arrayLiteral(change.related_ids)}::uuid[]`);
  }
  if (change.applies_to_plans !== undefined) {
    sets.push(sql`applies_to_plans = ${arrayLiteral(change.applies_to_plans)}::plan_t[]`);
  }
  if (change.platforms !== undefined) {
    sets.push(sql`platforms = ${arrayLiteral(change.platforms)}::text[]`);
  }
  return sets;
};

/** What an article's audit row records: its state and names, never its text. */
const articleState = (row: HelpArticleRow) => ({
  status: row.status,
  version: row.version,
  slug: row.slug,
  locale: row.locale,
  category_key: row.category_key,
  audience: row.audience,
});
const ARTICLE_PLAIN = ['slug', 'locale', 'audience', 'fields', 'step'];

/** The live staff articles' snapshot columns: the row and its live revision both `staff`. */
const STAFF_SUMMARY = sql`
  a.id::text AS id, a.slug, a.locale::text AS locale, c.key AS category_key,
  r.data ->> 'title' AS title, r.data ->> 'summary' AS summary,
  ${iso(sql`(r.data ->> 'last_reviewed_at')::timestamptz`)} AS last_reviewed_at`;
const STAFF_LIVE = sql`
  FROM help_articles a
  JOIN content_revisions r ON r.id = a.live_revision_id
  JOIN help_categories c ON c.id = a.category_id
 WHERE a.status <> 'archived'
   AND (a.unpublish_at IS NULL OR a.unpublish_at > now())
   AND a.audience = 'staff' AND r.data ->> 'audience' = 'staff'`;

const illegal = (detail: string) => new ProblemError('illegal_state', { detail });
const lastEditor = (permission: string, what: string) =>
  new ProblemError('permission', {
    permission,
    detail: `The article's last editor cannot ${what} it.`,
  });

export const postgresAdminHelpStore = (database: Database): AdminHelpStore => {
  const write = <T>(
    actor: HelpAdminActor,
    fn: (tx: Tx, audit: Parameters<Parameters<typeof withAuditedAdminTx>[2]>[1]) => Promise<T>,
  ) => withAuditedAdminTx(database, actor.context, fn).catch((e: unknown) => asProblem(e));
  const openArticle = async (tx: Tx, id: string) => {
    const row = await articleById(tx, id, true);
    if (!row) throw new ProblemError('not_found');
    return row;
  };

  return {
    categories: async () =>
      (await database.db.execute(sql`
        SELECT ${CATEGORY_COLUMNS} FROM help_categories c ORDER BY c.sort, c.id`)) as unknown as HelpCategoryRow[],

    createCategory: (actor, input) =>
      write(actor, async (tx, audit) => {
        const [row] = (await tx.execute(sql`
          INSERT INTO help_categories (key, title_key, icon, deep_link, sort, is_active)
          VALUES (${input.key}, ${input.title_key}, ${input.icon}, ${input.deep_link ?? null},
                  ${input.sort ?? 0}::smallint, ${input.is_active ?? true})
          RETURNING id::int AS id`)) as unknown as { id: number }[];
        const created = (await categoryById(tx, row!.id))!;
        await audit({
          action: 'help.category.create',
          targetType: 'help_categories',
          targetId: created.id,
          after: { key: created.key, sort: created.sort, is_active: created.is_active },
          plain: ['sort'],
        });
        return created;
      }),

    async patchCategory(actor, id, etag, change) {
      const current = await categoryById(database.db, id);
      if (!current) throw new ProblemError('not_found');
      if (current.etag !== etag) throw new ProblemError('precondition_failed');
      if (changedFields(CATEGORY_FIELDS, change, current).length === 0) return current;
      return write(actor, async (tx, audit) => {
        const row = await categoryById(tx, id, true);
        if (!row) throw new ProblemError('not_found');
        if (row.etag !== etag) throw new ProblemError('precondition_failed');
        const fields = changedFields(CATEGORY_FIELDS, change, row);
        const sets: SQL[] = [];
        if (fields.includes('key')) sets.push(sql`key = ${change.key}`);
        if (fields.includes('title_key')) sets.push(sql`title_key = ${change.title_key}`);
        if (fields.includes('icon')) sets.push(sql`icon = ${change.icon}`);
        if (fields.includes('deep_link')) sets.push(sql`deep_link = ${change.deep_link ?? null}`);
        if (fields.includes('sort')) sets.push(sql`sort = ${change.sort}::smallint`);
        if (fields.includes('is_active')) sets.push(sql`is_active = ${change.is_active}`);
        await tx.execute(
          sql`UPDATE help_categories SET ${sql.join(sets, sql`, `)} WHERE id = ${id}::smallint`,
        );
        const now = (await categoryById(tx, id))!;
        await audit({
          action: 'help.category.update',
          targetType: 'help_categories',
          targetId: id,
          before: { key: row.key, sort: row.sort, is_active: row.is_active, fields },
          after: { key: now.key, sort: now.sort, is_active: now.is_active, fields },
          plain: ['sort', 'fields'],
        });
        return now;
      });
    },

    articles: async (filter, limit) => {
      const after = filter.after
        ? sql`AND (a.updated_at, a.id) <
                 (timestamptz 'epoch' + ${filter.after.at}::bigint * interval '1 microsecond',
                  ${filter.after.id}::uuid)`
        : sql``;
      return (await database.db.execute(sql`
        SELECT ${SUMMARY_COLUMNS}, ${micros(sql`a.updated_at`)} AS position
          FROM help_articles a JOIN help_categories c ON c.id = a.category_id
         WHERE true
           ${filter.status ? sql`AND a.status = ${filter.status}::content_status_t` : sql``}
           ${filter.category ? sql`AND c.key = ${filter.category}` : sql``}
           ${filter.locale ? sql`AND a.locale = ${filter.locale}` : sql``}
           ${filter.audience ? sql`AND a.audience = ${filter.audience}` : sql``}
           ${after}
         ORDER BY a.updated_at DESC, a.id DESC
         LIMIT ${limit + 1}`)) as unknown as (HelpArticleSummaryRow & { position: string })[];
    },

    article: (id) => articleById(database.db, id),

    async categoryKeyOf(id) {
      const [row] = (await database.db.execute(sql`
        SELECT c.key FROM help_articles a JOIN help_categories c ON c.id = a.category_id
         WHERE a.id = ${id}::uuid`)) as unknown as { key: string }[];
      return row?.key ?? null;
    },

    createArticle: (actor, input) =>
      write(actor, async (tx, audit) => {
        const categoryId = await categoryIdOf(tx, input.category_key);
        await checkRelated(tx, input.related_ids ?? [], null);
        const [row] = (await tx.execute(sql`
          INSERT INTO help_articles (category_id, slug, locale, title, created_by, updated_by)
          VALUES (${categoryId}::smallint, ${input.slug}, ${input.locale}, ${input.title},
                  ${actor.adminId}::uuid, ${actor.adminId}::uuid)
          RETURNING id::text AS id`)) as unknown as { id: string }[];
        const id = row!.id;
        const { slug: _slug, title: _title, category_key: _key, ...rest } = input;
        const sets = articleSets(rest, null);
        if (sets.length > 0) {
          await tx.execute(
            sql`UPDATE help_articles SET ${sql.join(sets, sql`, `)} WHERE id = ${id}::uuid`,
          );
        }
        const created = (await articleById(tx, id))!;
        await audit({
          action: 'help.article.create',
          targetType: 'help_articles',
          targetId: id,
          after: articleState(created),
          plain: ARTICLE_PLAIN,
        });
        return created;
      }),

    async patchArticle(actor, id, version, change) {
      const current = await articleById(database.db, id);
      if (!current) throw new ProblemError('not_found');
      if (String(current.version) !== version) throw new ProblemError('precondition_failed');
      if (changedFields(ARTICLE_FIELDS, change, current).length === 0) return current;
      return write(actor, async (tx, audit) => {
        const row = await openArticle(tx, id);
        if (String(row.version) !== version) throw new ProblemError('precondition_failed');
        const fields = changedFields(ARTICLE_FIELDS, change, row);
        const picked = Object.fromEntries(fields.map((k) => [k, change[k]])) as ArticleFields;
        const categoryId = fields.includes('category_key')
          ? await categoryIdOf(tx, change.category_key!)
          : null;
        if (fields.includes('related_ids')) await checkRelated(tx, change.related_ids!, id);
        const sets = articleSets(picked, categoryId);
        await tx.execute(sql`
          UPDATE help_articles
             SET ${sql.join(sets, sql`, `)}, version = version + 1,
                 updated_by = ${actor.adminId}::uuid,
                 status = 'draft', native_reviewed_by = NULL, native_reviewed_at = NULL
           WHERE id = ${id}::uuid`);
        const now = (await articleById(tx, id))!;
        await audit({
          action: 'help.article.update',
          targetType: 'help_articles',
          targetId: id,
          before: { ...articleState(row), fields },
          after: { ...articleState(now), fields },
          plain: ARTICLE_PLAIN,
        });
        return now;
      });
    },

    step: (actor, id, step) =>
      write(actor, async (tx, audit) => {
        const row = await openArticle(tx, id);
        let set: SQL;
        switch (step) {
          case 'submit':
            if (row.status !== 'draft') throw illegal('Only a draft can be sent for review.');
            set = sql`status = 'in_review'`;
            break;
          case 'native_review':
            if (row.locale === 'en') throw illegal('An English article has no native review.');
            if (row.status !== 'draft' && row.status !== 'in_review') {
              throw illegal('Only a draft or an article in review takes a native review.');
            }
            set = sql`native_reviewed_by = ${actor.adminId}::uuid, native_reviewed_at = now()`;
            break;
          case 'approve': {
            if (row.status !== 'in_review') throw illegal('Only an article in review is approved.');
            // The guard picked the reviewer's permission by category; a category that changed
            // since is refused rather than approved under the other permission.
            const needed =
              row.category_key === SAFETY_CATEGORY ? SAFETY_REVIEW_PERMISSION : REVIEW_PERMISSION;
            if (actor.permission !== needed) {
              throw new ProblemError('permission', { permission: needed });
            }
            if (row.updated_by === actor.adminId) throw lastEditor(actor.permission, 'approve');
            if (row.locale !== 'en' && !row.native_reviewed_at) {
              throw illegal('A pcm or fr article needs its native review before approval.');
            }
            set = sql`status = 'approved', approved_by = ${actor.adminId}::uuid,
                      last_reviewed_at = now()`;
            break;
          }
          case 'publish':
            if (row.status !== 'approved') throw illegal('Only an approved article is published.');
            if (row.updated_by === actor.adminId) throw lastEditor(actor.permission, 'publish');
            set = sql`status = 'published', published_by = ${actor.adminId}::uuid`;
            break;
          case 'archive':
            if (row.status === 'archived') throw illegal('The article is already archived.');
            set = sql`status = 'archived'`;
            break;
        }
        await tx
          .execute(sql`UPDATE help_articles SET ${set} WHERE id = ${id}::uuid`)
          .catch((e: unknown) => asProblem(e, actor.permission));
        const now = (await articleById(tx, id))!;
        await audit({
          action: `help.article.${step}`,
          targetType: 'help_articles',
          targetId: id,
          before: articleState(row),
          after: { ...articleState(now), step },
          plain: ARTICLE_PLAIN,
        });
        return now;
      }),

    staffArticles: async () =>
      (await database.db.execute(sql`
        SELECT ${STAFF_SUMMARY} ${STAFF_LIVE}
         ORDER BY c.sort, c.id, r.data ->> 'title', a.locale, a.id`)) as unknown as StaffHelpArticleSummary[],

    async staffArticle(id) {
      const [row] = (await database.db.execute(sql`
        SELECT ${STAFF_SUMMARY}, COALESCE(r.data -> 'steps', '[]'::jsonb) AS steps,
               r.data ->> 'body_md' AS body_md
          ${STAFF_LIVE} AND a.id = ${id}::uuid`)) as unknown as StaffHelpArticle[];
      return row ?? null;
    },
  };
};
