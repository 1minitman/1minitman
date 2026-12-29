import type { ProblemCode } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext, type AuditFn } from '../../admin-access';
import { auditVerb, contentEtag, type CatalogueDef } from '../domain/definitions';
import { queueLanguageSiteBuild, type LanguageSiteQueue } from './site-rebuild';

// The admin side of the catalogues (MOD-02-API-07): reads, and the writes that need no approval,
// each in one audited transaction (rule 18; [ADM §1.2–§1.4]). Table and column names come from
// `CATALOGUES`, never from a request.

type Row = Record<string, unknown>;
export type CatalogueRow = Row & { etag: string };
export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };
export type WriteResult = { ok: true; row: CatalogueRow } | Refusal;

/** Enum columns: read as text, written with a cast. */
const ENUM_CASTS: Record<string, string> = { min_role: 'member_role_t' };
/** Array columns: written as `text[]` (a JavaScript array would expand into a value list). */
const ARRAY_COLUMNS = new Set(['aliases']);

const selectList = (d: CatalogueDef): SQL =>
  sql.join(
    d.columns.map((column) =>
      ENUM_CASTS[column]
        ? sql`${sql.identifier(column)}::text AS ${sql.identifier(column)}`
        : sql.identifier(column),
    ),
    sql`, `,
  );

/** A value as a SQL parameter of its column's type. */
export const valueOf = (column: string, value: unknown): SQL => {
  if (ARRAY_COLUMNS.has(column)) {
    const items = (value as string[]).map((item) => sql`${item}`);
    return items.length === 0 ? sql`'{}'::text[]` : sql`ARRAY[${sql.join(items, sql`, `)}]::text[]`;
  }
  const cast = ENUM_CASTS[column];
  return cast ? sql`${value}::${sql.identifier(cast)}` : sql`${value}`;
};

const orderBy = (d: CatalogueDef): SQL =>
  sql.join(
    d.orderBy.map((part) =>
      part.desc ? sql`${sql.identifier(part.column)} DESC` : sql.identifier(part.column),
    ),
    sql`, `,
  );

const idValue = (d: CatalogueDef, id: string | number): SQL =>
  d.id.kind === 'int' ? sql`${Number(id)}::int` : sql`${String(id)}`;

const withEtag = (d: CatalogueDef, row: Row): CatalogueRow => ({
  ...row,
  etag: contentEtag(d, row),
});

/** A UNIQUE violation anywhere in the cause chain (the driver error is wrapped by Drizzle). */
const isUniqueViolation = (error: unknown): boolean => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === '23505') return true;
  }
  return false;
};

/** Lock and read one row; null when it does not exist. */
export const lockRow = async (
  tx: Tx,
  d: CatalogueDef,
  id: string | number,
): Promise<Row | null> => {
  const [row] = (await tx.execute(sql`
    SELECT ${selectList(d)} FROM ${sql.identifier(d.table)}
     WHERE ${sql.identifier(d.id.column)} = ${idValue(d, id)} FOR UPDATE`)) as unknown as Row[];
  return row ?? null;
};

export interface CatalogueRepository {
  list(d: CatalogueDef, filter?: { setKey?: string }): Promise<CatalogueRow[]>;
  get(d: CatalogueDef, id: string | number): Promise<CatalogueRow | null>;
  optionSets(): Promise<Row[]>;
  /** Inserts a row; 409 `duplicate` on a taken key, 422 on an unknown option set. */
  /** `context` is the request's audit context under `catalogues.manage`, with its reason. */
  create(context: AuditContext, d: CatalogueDef, values: Row): Promise<WriteResult>;
  /**
   * Changes the direct fields of one row if it is still at `etag` (412 otherwise), and writes
   * `catalogue.<resource>.update` or `.deactivate`.
   */
  update(
    context: AuditContext,
    d: CatalogueDef,
    id: string | number,
    changes: Row,
    etag: string,
  ): Promise<WriteResult>;
  /** The row's content `ETag` now, or null when it does not exist (for approval requests). */
  currentEtag(d: CatalogueDef, id: string | number): Promise<string | null>;
}

class Stop extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}

/** The admin making the change (an admin context always has one). */
const adminOf = (context: AuditContext): string | undefined =>
  context.actorKind === 'admin' ? context.adminId : undefined;

export interface CatalogueRepositoryOptions {
  /** P-1176 (GAP-MOD15-36): queues the site build a language change needs; tests replace it. */
  queueSiteBuild?: LanguageSiteQueue;
}

export const createCatalogueRepository = (
  database: Database,
  options: CatalogueRepositoryOptions = {},
): CatalogueRepository => {
  const queueSiteBuild = options.queueSiteBuild ?? queueLanguageSiteBuild;
  const read = async (query: SQL): Promise<Row[]> =>
    (await database.db.execute(query)) as unknown as Row[];

  const audited = async (
    context: AuditContext,
    fn: (tx: Tx, audit: AuditFn) => Promise<Row>,
    d: CatalogueDef,
  ): Promise<WriteResult> => {
    try {
      const row = await withAuditedAdminTx(database, context, fn);
      return { ok: true, row: withEtag(d, row) };
    } catch (error) {
      if (error instanceof Stop) return error.refusal;
      if (isUniqueViolation(error)) {
        return { ok: false, code: 'duplicate', details: { detail: 'the key is already in use' } };
      }
      throw error;
    }
  };

  return {
    async list(d, filter) {
      const where =
        d.type === 'options' && filter?.setKey !== undefined
          ? sql`WHERE set_key = ${filter.setKey}`
          : sql``;
      const rows = await read(
        sql`SELECT ${selectList(d)} FROM ${sql.identifier(d.table)} ${where} ORDER BY ${orderBy(d)}`,
      );
      return rows.map((row) => withEtag(d, row));
    },

    async get(d, id) {
      const [row] = await read(
        sql`SELECT ${selectList(d)} FROM ${sql.identifier(d.table)}
             WHERE ${sql.identifier(d.id.column)} = ${idValue(d, id)}`,
      );
      return row ? withEtag(d, row) : null;
    },

    async optionSets() {
      return read(sql`
        SELECT key, label_key, question_key, multi_select, max_select, in_profile,
               in_preferences, premium_only, sort
          FROM option_sets ORDER BY sort, key`);
    },

    create: (context, d, values) =>
      audited(
        context,
        async (tx, audit) => {
          if (d.type === 'options') {
            const [set] = (await tx.execute(
              sql`SELECT 1 FROM option_sets WHERE key = ${values.set_key as string}`,
            )) as unknown as Row[];
            if (!set) {
              throw new Stop({
                ok: false,
                code: 'validation',
                details: {
                  errors: [
                    { path: 'set_key', code: 'invalid_format', message: 'No such option set' },
                  ],
                },
              });
            }
          }
          const columns = d.createColumns.filter((column) => values[column] !== undefined);
          const [row] = (await tx.execute(sql`
            INSERT INTO ${sql.identifier(d.table)}
                   (${sql.join(
                     columns.map((c) => sql.identifier(c)),
                     sql`, `,
                   )})
            VALUES (${sql.join(
              columns.map((c) => valueOf(c, values[c])),
              sql`, `,
            )})
            RETURNING ${selectList(d)}`)) as unknown as Row[];
          // P-1176 (GAP-MOD15-36): a language the website shows is built into it.
          if (d.type === 'languages') await queueSiteBuild(tx, null, row!, adminOf(context));
          await audit({
            action: `catalogue.${d.resource}.create`,
            targetType: d.resource,
            targetId: String(row![d.id.column]),
            before: null,
            after: row!,
            plain: d.columns,
          });
          return row!;
        },
        d,
      ),

    update: (context, d, id, changes, etag) =>
      audited(
        context,
        async (tx, audit) => {
          const before = await lockRow(tx, d, id);
          if (!before) throw new Stop({ ok: false, code: 'not_found' });
          if (contentEtag(d, before) !== etag) {
            throw new Stop({
              ok: false,
              code: 'precondition_failed',
              details: { detail: 'The resource changed since it was read.' },
            });
          }
          // TRX-027: catalogue edits are for non-app languages; an app language is a market.
          if (d.type === 'languages' && before.is_app_locale === true) {
            throw new Stop({
              ok: false,
              code: 'illegal_state',
              details: { detail: 'an app language changes only under Markets (config.markets)' },
            });
          }
          const columns = d.direct.filter((column) => changes[column] !== undefined);
          const [after] = (await tx.execute(sql`
            UPDATE ${sql.identifier(d.table)}
               SET ${sql.join(
                 columns.map((c) => sql`${sql.identifier(c)} = ${valueOf(c, changes[c])}`),
                 sql`, `,
               )}
             WHERE ${sql.identifier(d.id.column)} = ${idValue(d, id)}
            RETURNING ${selectList(d)}`)) as unknown as Row[];
          // P-1176 (GAP-MOD15-36): a change to the website's languages is built into it.
          if (d.type === 'languages') await queueSiteBuild(tx, before, after!, adminOf(context));
          await audit({
            action: `catalogue.${d.resource}.${auditVerb(before, changes)}`,
            targetType: d.resource,
            targetId: String(id),
            before,
            after: after!,
            plain: d.columns,
          });
          return after!;
        },
        d,
      ),

    async currentEtag(d, id) {
      const row = await this.get(d, id);
      return row ? row.etag : null;
    },
  };
};
