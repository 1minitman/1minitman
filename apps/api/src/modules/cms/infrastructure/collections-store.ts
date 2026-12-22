import type { Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { categoryToken } from '../domain/collections';
import { mapDatabaseRefusal } from '../domain/content';
import { isoInstant, type Row, type StoreResult } from './cms-store';

/*
 * Journal categories and authors (MOD-15-API-06a, P-0854; TRX-628). Plain rows, not workflow
 * items: an author is named by an article and shown with it when the article publishes (rule 6
 * checks the photo then). Categories are seeded; an editor changes a category's sort and whether
 * it is active only (Q4). Every write is one audited transaction as the admin API, with `If-Match`:
 * a category's tag is its sort and active flag, an author's its `updated_at` (migration 0249, Q5).
 */

export interface CmsCollectionsStore {
  categories(): Promise<Row[]>;
  patchCategory(
    context: AuditContext,
    id: number,
    token: string,
    fields: { sort?: number; is_active?: boolean },
  ): Promise<StoreResult<Row>>;
  authors(query: {
    limit: number;
    after?: { name: string; id: string };
    isActive?: boolean;
  }): Promise<{ items: Row[]; nextCursor: string | null }>;
  author(id: string): Promise<Row | null>;
  createAuthor(context: AuditContext, input: Row): Promise<StoreResult<Row>>;
  patchAuthor(
    context: AuditContext,
    id: string,
    token: string,
    fields: Row,
  ): Promise<StoreResult<Row>>;
}

/** An author's columns, with its `If-Match` token (`updated_at` in microseconds, as `versionToken`). */
const AUTHOR_COLUMNS = sql`id, name, role_key, photo_id, consent_ref, is_active, created_at,
  updated_at, ((extract(epoch from updated_at) * 1000000)::bigint)::text AS etag`;

/** The author fields an editor sets. */
export const AUTHOR_FIELDS = ['name', 'role_key', 'photo_id', 'consent_ref', 'is_active'] as const;

const serialiseAuthor = (row: Row): Row => ({
  ...row,
  created_at: isoInstant(row.created_at),
  updated_at: isoInstant(row.updated_at),
});

const serialiseCategory = (row: Row): Row => ({
  ...row,
  etag: categoryToken(row as { sort: number; is_active: boolean }),
});

class Refused extends Error {
  constructor(readonly result: Extract<StoreResult<never>, { ok: false }>) {
    super(result.code);
  }
}

const stale = (): never => {
  throw new Refused({
    ok: false,
    code: 'precondition_failed',
    detail: 'The resource changed since it was read.',
  });
};

/** A photo needs its consent reference (the CHECK [SQL]; rule 6). */
const photoIssue = (merged: Row) =>
  merged.photo_id && !merged.consent_ref
    ? new Refused({
        ok: false,
        code: 'validation',
        errors: [
          {
            path: 'consent_ref',
            code: 'required',
            message: 'A photo needs its consent reference [media_consent]',
          },
        ],
      })
    : null;

const assignments = (fields: Row): SQL =>
  sql.join(
    Object.entries(fields).map(([column, value]) => sql`${sql.identifier(column)} = ${value}`),
    sql`, `,
  );

export const postgresCmsCollectionsStore = (database: Database): CmsCollectionsStore => {
  const db = database.db;

  const run = async <T>(
    context: AuditContext,
    fn: Parameters<typeof withAuditedAdminTx<T>>[2],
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

  return {
    async categories() {
      const rows = (await db.execute(sql`
        SELECT id, slug, name_key, sort, requires_ts_review, is_active FROM journal_categories
         ORDER BY sort, id`)) as unknown as Row[];
      return rows.map(serialiseCategory);
    },

    patchCategory: (context, id, token, fields) =>
      run(context, async (tx, audit) => {
        const rows = (await tx.execute(sql`
          SELECT id, slug, name_key, sort, requires_ts_review, is_active FROM journal_categories
           WHERE id = ${id} FOR UPDATE`)) as unknown as Row[];
        const row =
          rows[0] ??
          (() => {
            throw new Refused({ ok: false, code: 'not_found' });
          })();
        if (categoryToken(row as { sort: number; is_active: boolean }) !== token) stale();
        const changes: Row = {};
        if (fields.sort !== undefined) changes.sort = fields.sort;
        if (fields.is_active !== undefined) changes.is_active = fields.is_active;
        await tx.execute(
          sql`UPDATE journal_categories SET ${assignments(changes)} WHERE id = ${id}`,
        );
        const after = { ...row, ...changes };
        await audit({
          action: 'cms.category.update',
          targetType: 'journal_categories',
          targetId: String(id),
          before: Object.fromEntries(Object.keys(changes).map((key) => [key, row[key]])),
          after: changes,
          plain: ['sort', 'is_active'],
        });
        return serialiseCategory(after);
      }),

    async authors(query) {
      const filters: SQL[] = [sql`true`];
      if (query.isActive !== undefined) filters.push(sql`is_active = ${query.isActive}`);
      if (query.after) {
        filters.push(sql`(name, id) > (${query.after.name}, ${query.after.id}::uuid)`);
      }
      const rows = (await db.execute(sql`
        SELECT ${AUTHOR_COLUMNS} FROM journal_authors WHERE ${sql.join(filters, sql` AND `)}
         ORDER BY name, id LIMIT ${query.limit + 1}`)) as unknown as Row[];
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(serialiseAuthor),
        nextCursor:
          rows.length > query.limit && last
            ? Buffer.from(
                JSON.stringify({ l: 'journal_authors', v: [String(last.name), String(last.id)] }),
              ).toString('base64url')
            : null,
      };
    },

    async author(id) {
      const rows = (await db.execute(sql`
        SELECT ${AUTHOR_COLUMNS} FROM journal_authors WHERE id = ${id}::uuid`)) as unknown as Row[];
      return rows[0] ? serialiseAuthor(rows[0]) : null;
    },

    createAuthor: (context, input) =>
      run(context, async (tx, audit) => {
        const refused = photoIssue(input);
        if (refused) throw refused;
        const columns = Object.keys(input);
        const rows = (await tx.execute(sql`
          INSERT INTO journal_authors (${sql.join(
            columns.map((column) => sql.identifier(column)),
            sql`, `,
          )})
          VALUES (${sql.join(
            columns.map((column) => sql`${input[column]}`),
            sql`, `,
          )})
          RETURNING ${AUTHOR_COLUMNS}`)) as unknown as Row[];
        const row = rows[0]!;
        await audit({
          action: 'cms.author.create',
          targetType: 'journal_authors',
          targetId: String(row.id),
          // An author's name is a person's: kept out of the audit row's plain fields.
          after: input,
          plain: ['role_key', 'photo_id', 'consent_ref', 'is_active'],
        });
        return serialiseAuthor(row);
      }),

    patchAuthor: (context, id, token, fields) =>
      run(context, async (tx, audit) => {
        const rows = (await tx.execute(sql`
          SELECT ${AUTHOR_COLUMNS} FROM journal_authors WHERE id = ${id}::uuid FOR UPDATE`)) as unknown as Row[];
        const row =
          rows[0] ??
          (() => {
            throw new Refused({ ok: false, code: 'not_found' });
          })();
        if (String(row.etag) !== token) stale();
        const refused = photoIssue({ ...row, ...fields });
        if (refused) throw refused;
        if (Object.keys(fields).length > 0) {
          await tx.execute(
            sql`UPDATE journal_authors SET ${assignments(fields)} WHERE id = ${id}::uuid`,
          );
        } else {
          // Nothing to change still moves the tag, as any other save does.
          await tx.execute(
            sql`UPDATE journal_authors SET is_active = is_active WHERE id = ${id}::uuid`,
          );
        }
        const after = (
          (await tx.execute(sql`
          SELECT ${AUTHOR_COLUMNS} FROM journal_authors WHERE id = ${id}::uuid`)) as unknown as Row[]
        )[0]!;
        const changed = Object.keys(fields).filter(
          (key) => JSON.stringify(row[key] ?? null) !== JSON.stringify(fields[key] ?? null),
        );
        await audit({
          action: 'cms.author.update',
          targetType: 'journal_authors',
          targetId: id,
          before: Object.fromEntries(changed.map((key) => [key, row[key] ?? null])),
          after: Object.fromEntries(changed.map((key) => [key, fields[key] ?? null])),
          plain: ['role_key', 'photo_id', 'consent_ref', 'is_active'],
        });
        return serialiseAuthor(after);
      }),
  };
};
