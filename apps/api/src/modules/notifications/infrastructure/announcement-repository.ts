import type { ProblemCode } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import {
  ANNOUNCEMENT_FIELDS,
  ANNOUNCEMENT_KEYS,
  announcementProblem,
  decodeAnnouncementCursor,
  encodeAnnouncementCursor,
  isEveryone,
  lockedFields,
  type AnnouncementField,
} from '../domain/announcements';

// The admin announcement reads and the writes that need no approval (MOD-11-API-05c; [ADM A26];
// GAP-MOD11-41 to -48). Each write is one audited transaction on the row it holds locked and
// checks the `ETag` there. Publishing to every member is the approval executor's
// (announcement-executors.ts).

type Row = Record<string, unknown>;
export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };
export type Result<T> = { ok: true; value: T } | Refusal;
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
  prev_cursor: null;
  has_more: boolean;
}

/** Every field: the row holds no personal data (`created_by` is a staff id). */
export const ANNOUNCEMENT_PLAIN = [
  ...ANNOUNCEMENT_FIELDS,
  'status',
  'approval_id',
  'created_by',
] as const;

/** `updated_at` in microseconds since the epoch, as TRX-136 tags rows without a version. */
const ETAG = sql`((extract(epoch from a.updated_at) * 1000000)::bigint)::text`;

const COLUMNS = sql`a.id, a.title_key, a.body_key, a.cta_label_key, a.cta_deep_link, a.placement,
  a.audience, a.starts_at, a.ends_at, a.dismissible, a.priority, a.status::text AS status,
  a.approval_id, a.created_by, a.created_at, a.updated_at, ${ETAG} AS etag`;

const iso = (value: unknown) =>
  value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

export const announcementOut = (row: Row): Row => ({
  ...row,
  cta_label_key: row.cta_label_key ?? null,
  cta_deep_link: row.cta_deep_link ?? null,
  approval_id: row.approval_id ?? null,
  created_by: row.created_by ?? null,
  priority: Number(row.priority),
  starts_at: iso(row.starts_at),
  ends_at: iso(row.ends_at),
  created_at: iso(row.created_at),
  updated_at: iso(row.updated_at),
});

/** The response body: the row without its `ETag`, which goes in the header. */
export const announcementBody = ({ etag: _etag, ...row }: Row): Row => row;

/** Ends a write transaction with a refusal; nothing is written or audited. */
class Stop extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}
const stop = (code: ProblemCode, details?: Record<string, unknown>): never => {
  throw new Stop({ ok: false, code, ...(details ? { details } : {}) });
};
export const fieldErrors = (path: string, message: string) => ({
  errors: [{ path, code: 'invalid_format', message }],
});
const fieldStop = (path: string, message: string): never =>
  stop('validation', fieldErrors(path, message));

const rows = async (tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];

/** The row as it is now, locked. */
export const lockAnnouncement = async (tx: Tx, id: string): Promise<Row | null> => {
  const [row] = await rows(
    tx,
    sql`SELECT ${COLUMNS} FROM in_app_announcements a WHERE a.id = ${id} FOR UPDATE`,
  );
  return row ? announcementOut(row) : null;
};

/**
 * GAP-MOD11-45: each key the announcement names has published `en` text. The first that has
 * none, as a field problem, or null.
 */
export const keysProblem = async (
  tx: Tx,
  row: Row,
): Promise<{ path: string; message: string } | null> => {
  for (const field of ANNOUNCEMENT_KEYS) {
    const key = row[field];
    if (key === null || key === undefined) continue;
    const [found] = await rows(
      tx,
      sql`SELECT 1 FROM i18n_strings
           WHERE key = ${key as string} AND locale = 'en' AND status = 'published' LIMIT 1`,
    );
    if (!found) return { path: field, message: 'This key has no published English text' };
  }
  return null;
};

const audited = <T>(
  database: Database,
  context: AuditContext,
  fn: Parameters<typeof withAuditedAdminTx<T>>[2],
) =>
  withAuditedAdminTx(database, context, fn)
    .then((value): Result<T> => ({ ok: true, value }))
    .catch((error: unknown) => {
      if (error instanceof Stop) return error.refusal;
      throw error;
    });

const pick = (row: Row, fields: readonly string[]) =>
  Object.fromEntries(fields.map((field) => [field, row[field] ?? null]));

/** The row at `etag`, locked, or a refusal: missing (404) or changed since read (412). */
const lockAt = async (tx: Tx, id: string, etag: string) => {
  const row = await lockAnnouncement(tx, id);
  if (!row) return stop('not_found');
  if (row.etag !== etag) {
    return stop('precondition_failed', { detail: 'The announcement changed since it was read.' });
  }
  return row;
};

const valueOf = (field: AnnouncementField, value: unknown): SQL => {
  if (field === 'placement') return sql`${`{${(value as string[]).join(',')}}`}::text[]`;
  if (field === 'audience') return sql`${JSON.stringify(value)}::jsonb`;
  return sql`${value as string | number | boolean | null}`;
};

export interface AnnouncementCreate {
  title_key: string;
  body_key: string;
  cta_label_key: string | null;
  cta_deep_link: string | null;
  placement: string[];
  audience: Record<string, unknown>;
  starts_at: string;
  ends_at: string | null;
  dismissible: boolean;
  priority: number;
}
export type AnnouncementChanges = Partial<Record<AnnouncementField, unknown>>;

export interface AnnouncementListQuery {
  limit: number;
  cursor?: string | undefined;
  status?: string | undefined;
  placement?: string | undefined;
}

export interface AnnouncementRepository {
  list(query: AnnouncementListQuery): Promise<Page<Row>>;
  /** The row with its `etag`. */
  get(id: string): Promise<Row | null>;
  create(context: AuditContext, values: AnnouncementCreate): Promise<Result<Row>>;
  update(
    context: AuditContext,
    id: string,
    etag: string,
    changes: AnnouncementChanges,
  ): Promise<Result<Row>>;
  /** A draft with a narrowed audience goes live at once; `{}` is refused (it needs approval). */
  publish(context: AuditContext, id: string, etag: string): Promise<Result<Row>>;
  /** Ends a draft or a published announcement; `archived` is final. */
  end(context: AuditContext, id: string, etag: string): Promise<Result<Row>>;
}

export const createAnnouncementRepository = (database: Database): AnnouncementRepository => {
  const one = async (tx: Tx | Database['db'], id: string) => {
    const [row] = await rows(
      tx,
      sql`SELECT ${COLUMNS} FROM in_app_announcements a WHERE a.id = ${id}`,
    );
    return row ? announcementOut(row) : null;
  };

  return {
    async list({ limit, cursor, status, placement }) {
      const before = cursor ? decodeAnnouncementCursor(cursor) : null;
      const where: SQL[] = [sql`true`];
      if (before) where.push(sql`a.id < ${before}::uuid`);
      if (status) where.push(sql`a.status::text = ${status}`);
      if (placement) where.push(sql`${placement} = ANY (a.placement)`);
      const found = await rows(
        database.db,
        sql`SELECT ${COLUMNS} FROM in_app_announcements a
             WHERE ${sql.join(where, sql` AND `)}
             ORDER BY a.id DESC LIMIT ${limit + 1}`,
      );
      const items = found.slice(0, limit).map((row) => announcementBody(announcementOut(row)));
      const hasMore = found.length > limit;
      return {
        items,
        next_cursor: hasMore ? encodeAnnouncementCursor(items.at(-1)!.id as string) : null,
        prev_cursor: null,
        has_more: hasMore,
      };
    },

    get: (id) => one(database.db, id),

    create: (context, values) =>
      audited(database, context, async (tx, audit) => {
        const problem = announcementProblem(values);
        if (problem) fieldStop(problem.path, problem.message);
        const createdBy = context.actorKind === 'admin' ? context.adminId : null;
        const [inserted] = await rows(
          tx,
          sql`INSERT INTO in_app_announcements
                (title_key, body_key, cta_label_key, cta_deep_link, placement, audience, starts_at,
                 ends_at, dismissible, priority, status, created_by)
              VALUES (${values.title_key}, ${values.body_key}, ${values.cta_label_key},
                      ${values.cta_deep_link}, ${valueOf('placement', values.placement)},
                      ${valueOf('audience', values.audience)}, ${values.starts_at},
                      ${values.ends_at}, ${values.dismissible}, ${values.priority}, 'draft',
                      ${createdBy})
              RETURNING id`,
        );
        const created = (await one(tx, inserted!.id as string))!;
        await audit({
          action: 'announcement.create',
          targetType: 'in_app_announcements',
          targetId: created.id as string,
          before: null,
          after: pick(created, ANNOUNCEMENT_PLAIN),
          plain: ANNOUNCEMENT_PLAIN,
        });
        return created;
      }),

    update: (context, id, etag, changes) =>
      audited(database, context, async (tx, audit) => {
        const locked = await lockAt(tx, id, etag);
        if (locked.status === 'archived') stop('illegal_state', { cause: 'archived' });
        const fields = ANNOUNCEMENT_FIELDS.filter((field) => changes[field] !== undefined);
        if (locked.status === 'published') {
          const refused = lockedFields(fields);
          if (refused.length > 0) {
            stop('illegal_state', {
              cause: 'published_locked',
              detail: `A published announcement changes only its end, priority and dismissible, not ${refused.join(', ')}.`,
            });
          }
        }
        const next = { ...locked, ...changes } as Row;
        const problem = announcementProblem(next as never);
        if (problem) fieldStop(problem.path, problem.message);
        const set = fields.map(
          (field) => sql`${sql.identifier(field)} = ${valueOf(field, changes[field])}`,
        );
        await tx.execute(
          sql`UPDATE in_app_announcements SET ${sql.join(set, sql`, `)} WHERE id = ${id}`,
        );
        const changed = (await one(tx, id))!;
        await audit({
          action: 'announcement.update',
          targetType: 'in_app_announcements',
          targetId: id,
          before: pick(locked, fields),
          after: pick(changed, fields),
          plain: ANNOUNCEMENT_PLAIN,
        });
        return changed;
      }),

    publish: (context, id, etag) =>
      audited(database, context, async (tx, audit) => {
        const locked = await lockAt(tx, id, etag);
        if (locked.status !== 'draft') stop('illegal_state', { cause: 'not_draft' });
        if (isEveryone(locked.audience as Row))
          stop('illegal_state', { cause: 'approval_required' });
        const problem = await keysProblem(tx, locked);
        if (problem) fieldStop(problem.path, problem.message);
        await tx.execute(
          sql`UPDATE in_app_announcements SET status = 'published' WHERE id = ${id}`,
        );
        const changed = (await one(tx, id))!;
        await audit({
          action: 'announcement.update',
          targetType: 'in_app_announcements',
          targetId: id,
          before: { status: locked.status },
          after: { status: changed.status },
          plain: ANNOUNCEMENT_PLAIN,
        });
        return changed;
      }),

    end: (context, id, etag) =>
      audited(database, context, async (tx, audit) => {
        const locked = await lockAt(tx, id, etag);
        if (locked.status === 'archived') stop('illegal_state', { cause: 'archived' });
        await tx.execute(sql`UPDATE in_app_announcements SET status = 'archived' WHERE id = ${id}`);
        const changed = (await one(tx, id))!;
        await audit({
          action: 'announcement.end',
          targetType: 'in_app_announcements',
          targetId: id,
          before: { status: locked.status },
          after: { status: changed.status },
          plain: ANNOUNCEMENT_PLAIN,
        });
        return changed;
      }),
  };
};
