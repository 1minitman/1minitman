import type { ProblemCode } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import {
  decodeCursor,
  DIRECT_FIELDS,
  encodeCursor,
  templateProblem,
  type DirectField,
} from '../domain/templates';

// The admin template reads and the writes that need no approval (MOD-11-API-04a; [ADM A25];
// TRX-152). Each write is one audited transaction on the row it holds locked; a change of
// `required_channels` is the approval executor's (template-executors.ts).

type Row = Record<string, unknown>;
export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };
export type Result<T> = { ok: true; value: T } | Refusal;
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
  prev_cursor: null;
  has_more: boolean;
}

/** The fields of a template no audit value needs masking for: the row holds no personal data. */
export const TEMPLATE_PLAIN = [
  'code',
  'category_key',
  'channels',
  'required_channels',
  'trigger_desc',
  'title_key',
  'body_key',
  'deep_link',
  'email_template',
  'throttle_rule',
  'bypass_quiet_hours',
  'is_active',
  'version',
] as const;

const LOCALE_ORDER = sql`ARRAY['en', 'pcm', 'fr']`;

/**
 * A template with what A25's list shows beside it: the locales whose title and body are both
 * published, and the rows sent in the last 7 days.
 */
const COLUMNS = sql`t.code, t.category_key, t.channels::text[] AS channels,
  t.required_channels::text[] AS required_channels, t.trigger_desc, t.title_key, t.body_key,
  t.deep_link, t.email_template, t.throttle_rule, t.bypass_quiet_hours, t.is_active, t.version,
  t.updated_at,
  coalesce((SELECT array_agg(s.locale ORDER BY array_position(${LOCALE_ORDER}, s.locale))
              FROM (SELECT locale FROM i18n_strings
                     WHERE key IN (t.title_key, t.body_key) AND status = 'published'
                       AND locale = ANY(${LOCALE_ORDER})
                     GROUP BY locale
                    HAVING count(DISTINCT key) = CASE WHEN t.title_key = t.body_key THEN 1 ELSE 2 END
                   ) s), '{}') AS locales_ready`;

const SENT_7D = sql`(SELECT template_code, count(*)::int AS sent FROM notifications
                      WHERE sent_at >= now() - interval '7 days' AND template_code IS NOT NULL
                      GROUP BY template_code)`;

export const templateOut = (row: Row): Row => ({
  ...row,
  email_template: row.email_template ?? null,
  updated_at: new Date(row.updated_at as string | Date).toISOString(),
  sent_7d: Number(row.sent_7d ?? 0),
});

/** Ends a write transaction with a refusal; nothing is written or audited. */
class Stop extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}
const stop = (code: ProblemCode, details?: Record<string, unknown>): never => {
  throw new Stop({ ok: false, code, ...(details ? { details } : {}) });
};
const fieldStop = (path: string, message: string): never =>
  stop('validation', { errors: [{ path, code: 'invalid_format', message }] });

const rows = async (tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];

/** The category and both keys exist (data first: nothing is created against a missing key). */
const checkReferences = async (
  tx: Tx,
  values: { category_key?: string; title_key?: string; body_key?: string },
) => {
  if (values.category_key !== undefined) {
    const [found] = await rows(
      tx,
      sql`SELECT 1 FROM notification_categories WHERE key = ${values.category_key}`,
    );
    if (!found) fieldStop('category_key', 'No such category');
  }
  for (const field of ['title_key', 'body_key'] as const) {
    const key = values[field];
    if (key === undefined) continue;
    const [found] = await rows(tx, sql`SELECT 1 FROM i18n_strings WHERE key = ${key} LIMIT 1`);
    if (!found) fieldStop(field, 'No translation has this key');
  }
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
      // Two creates of one code at once: the second meets the primary key.
      if (isUniqueViolation(error)) {
        return {
          ok: false as const,
          code: 'duplicate' as const,
          details: { detail: 'a template has this code' },
        };
      }
      throw error;
    });

const isUniqueViolation = (error: unknown): boolean => {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as never) {
    if (e.code === '23505') return true;
  }
  return false;
};

export interface TemplateCreate {
  code: string;
  category_key: string;
  trigger_desc: string;
  channels: string[];
  title_key: string;
  body_key: string;
  deep_link: string;
  email_template?: string | null | undefined;
  bypass_quiet_hours: boolean;
  is_active: boolean;
}
export type TemplateChanges = Partial<Record<DirectField, unknown>>;

export interface TemplateRepository {
  list(query: { limit: number; cursor?: string | undefined }): Promise<Page<Row>>;
  get(code: string): Promise<Row | null>;
  create(context: AuditContext, values: TemplateCreate): Promise<Result<Row>>;
  /** The direct fields, on the row at `version`; the version goes up by one. */
  update(
    context: AuditContext,
    code: string,
    version: string,
    changes: TemplateChanges,
  ): Promise<Result<Row>>;
}

export const createTemplateRepository = (database: Database): TemplateRepository => {
  const one = async (tx: Tx | Database['db'], code: string) => {
    const [row] = await rows(
      tx,
      sql`SELECT ${COLUMNS}, coalesce(s.sent, 0) AS sent_7d
            FROM notification_templates t
            LEFT JOIN ${SENT_7D} s ON s.template_code = t.code
           WHERE t.code = ${code}`,
    );
    return row ? templateOut(row) : null;
  };

  return {
    async list({ limit, cursor }) {
      const after = cursor ? decodeCursor(cursor) : null;
      const found = await rows(
        database.db,
        sql`SELECT ${COLUMNS}, coalesce(s.sent, 0) AS sent_7d
              FROM notification_templates t
              LEFT JOIN ${SENT_7D} s ON s.template_code = t.code
             ${after ? sql`WHERE t.code > ${after}` : sql``}
             ORDER BY t.code LIMIT ${limit + 1}`,
      );
      const items = found.slice(0, limit).map(templateOut);
      const hasMore = found.length > limit;
      return {
        items,
        next_cursor: hasMore ? encodeCursor(items.at(-1)!.code as string) : null,
        prev_cursor: null,
        has_more: hasMore,
      };
    },

    get: (code) => one(database.db, code),

    create: (context, values) =>
      audited(database, context, async (tx, audit) => {
        const [taken] = await rows(
          tx,
          sql`SELECT 1 FROM notification_templates WHERE code = ${values.code} FOR UPDATE`,
        );
        if (taken) stop('duplicate', { detail: 'a template has this code' });
        await checkReferences(tx, values);
        const problem = templateProblem({ ...values, required_channels: [] });
        if (problem) fieldStop(problem.path, problem.message);
        await tx.execute(sql`
          INSERT INTO notification_templates
            (code, category_key, channels, required_channels, trigger_desc, title_key, body_key,
             deep_link, email_template, throttle_rule, bypass_quiet_hours, is_active)
          VALUES (${values.code}, ${values.category_key},
                  ${`{${values.channels.join(',')}}`}::notif_channel_t[], '{}', ${values.trigger_desc},
                  ${values.title_key}, ${values.body_key}, ${values.deep_link},
                  ${values.email_template ?? null}, 'instant', ${values.bypass_quiet_hours},
                  ${values.is_active})`);
        const created = (await one(tx, values.code))!;
        await audit({
          action: 'template.create',
          targetType: 'notification_templates',
          targetId: values.code,
          before: null,
          after: Object.fromEntries(TEMPLATE_PLAIN.map((field) => [field, created[field]])),
          plain: TEMPLATE_PLAIN,
        });
        return created;
      }),

    update: (context, code, version, changes) =>
      audited(database, context, async (tx, audit) => {
        const [locked] = await rows(
          tx,
          sql`SELECT code, category_key, channels::text[] AS channels,
                     required_channels::text[] AS required_channels, title_key, body_key, deep_link,
                     email_template, bypass_quiet_hours, is_active, version
                FROM notification_templates WHERE code = ${code} FOR UPDATE`,
        );
        if (!locked) return stop('not_found');
        if (String(locked.version) !== version) {
          return stop('precondition_failed', { detail: 'The template changed since it was read.' });
        }
        const fields = DIRECT_FIELDS.filter((field) => changes[field] !== undefined);
        const next = { ...locked, ...changes } as Row;
        await checkReferences(tx, {
          ...(changes.title_key !== undefined ? { title_key: changes.title_key as string } : {}),
          ...(changes.body_key !== undefined ? { body_key: changes.body_key as string } : {}),
        });
        const problem = templateProblem({
          category_key: next.category_key as string,
          channels: next.channels as string[],
          required_channels: next.required_channels as string[],
          bypass_quiet_hours: next.bypass_quiet_hours as boolean,
        });
        if (problem) fieldStop(problem.path, problem.message);
        const set = fields.map((field) =>
          field === 'channels'
            ? sql`channels = ${`{${(changes.channels as string[]).join(',')}}`}::notif_channel_t[]`
            : sql`${sql.identifier(field)} = ${changes[field] as string | boolean | null}`,
        );
        await tx.execute(sql`
          UPDATE notification_templates SET ${sql.join(set, sql`, `)}, version = version + 1
           WHERE code = ${code}`);
        const changed = (await one(tx, code))!;
        await audit({
          action: 'template.update',
          targetType: 'notification_templates',
          targetId: code,
          before: Object.fromEntries([...fields, 'version'].map((field) => [field, locked[field]])),
          after: Object.fromEntries([...fields, 'version'].map((field) => [field, changed[field]])),
          plain: TEMPLATE_PLAIN,
        });
        return changed;
      }),
  };
};
