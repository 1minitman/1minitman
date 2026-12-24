import { createHash } from 'node:crypto';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { withAuditedAdminTx, type AuditContext, type AuditFn } from '../../admin-access';
import { contentIssue, fieldErrorsOf, type ContentIssue } from '../domain/content';
import { checkSetting, needsApproval, redirectIssues } from '../domain/settings';
import { cursorInstant, isoInstant, type Row, type StoreResult } from './cms-store';
import { queuePublishRun } from './publish-queue';

/*
 * A28 site settings and redirects (MOD-15-API-04, P-0579; TRX-364), as the admin API, each write
 * in one audited transaction. A settings key that needs approval is never written here: its
 * change goes through the engine (`settings-executors.ts`). A redirect's `ETag` is a digest of the
 * fields an editor sets (the table has no version); the database refuses a chain (409).
 */

type Refusal = Extract<StoreResult<never>, { ok: false }>;
class Refused extends Error {
  constructor(readonly result: Refusal) {
    super(result.code);
  }
}
const refuse = (result: Refusal): never => {
  throw new Refused(result);
};

/** The first SQLSTATE and message in an error's `cause` chain. */
const pgError = (error: unknown) => {
  let found = error as { code?: unknown; message?: string; cause?: unknown } | undefined;
  while (found && typeof found.code !== 'string') found = found.cause as typeof found;
  return { code: found?.code as string | undefined, message: found?.message ?? '' };
};

const run = async <T>(
  database: Database,
  context: AuditContext,
  fn: (tx: Tx, audit: AuditFn) => Promise<T>,
): Promise<StoreResult<T>> => {
  try {
    return { ok: true, value: await withAuditedAdminTx(database, context, fn) };
  } catch (error) {
    if (error instanceof Refused) return error.result;
    const { code, message } = pgError(error);
    if (code === '23505')
      return { ok: false, code: 'duplicate', detail: 'That path is already redirected.' };
    if (code === '23514' && message.includes('would chain')) {
      return { ok: false, code: 'illegal_state', detail: 'A redirect may not chain to another.' };
    }
    if (code === '23514') return { ok: false, code: 'validation', detail: message };
    throw error;
  }
};

/**
 * The settings and redirect columns that hold an instant, listed on purpose (#574, as #562's
 * CMS_TIME_COLUMNS): raw `SELECT *` reads give them back as Postgres text, so each is turned into
 * ISO 8601 for the contract; every other field is left as read.
 */
export const SETTINGS_TIME_COLUMNS: ReadonlySet<string> = new Set([
  'created_at',
  'updated_at',
  'expires_at',
  'last_hit_at',
]);

/**
 * The integer columns read as `bigint` (#574): Postgres hands `int8` back as text, and the
 * contract declares a number. Converted only when the value is a safe integer; otherwise it throws.
 */
export const SETTINGS_INTEGER_COLUMNS: ReadonlySet<string> = new Set(['hits']);

export const safeInteger = (value: unknown): number => {
  const number = typeof value === 'number' ? value : Number(value);
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error('not an integer');
  if (!Number.isSafeInteger(number)) throw new Error(`not a safe integer: ${String(value)}`);
  return number;
};

const iso = (row: Row): Row =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => {
      if (v === null || v === undefined) return [k, v];
      if (SETTINGS_TIME_COLUMNS.has(k)) return [k, isoInstant(v)];
      if (SETTINGS_INTEGER_COLUMNS.has(k)) return [k, safeInteger(v)];
      return [k, v];
    }),
  );

/** A settings row as the API returns it. */
const setting = (row: Row): Row => ({
  ...iso(row),
  etag: String(row.version),
  approval: needsApproval(String(row.key)),
});

/** The fields of a redirect an editor sets, and its `ETag` (a digest of them). */
const REDIRECT_FIELDS = ['to_target', 'code', 'locale', 'expires_at'] as const;
const redirectTag = (row: Row): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        REDIRECT_FIELDS.map((f) =>
          row[f] instanceof Date ? (row[f] as Date).toISOString() : (row[f] ?? null),
        ),
      ),
    )
    .digest('hex')
    .slice(0, 24);
const redirect = (row: Row): Row => ({ ...iso(row), etag: redirectTag(row) });

const adminOf = (context: AuditContext): string | null =>
  context.actorKind === 'admin' ? context.adminId : null;

export interface RedirectQuery {
  limit: number;
  after?: { createdAt: string; id: string };
  source?: string;
  fromPath?: string;
}

export interface CmsSettingsStore {
  listSettings(): Promise<Row[]>;
  /** The key's current `ETag` (its version); null when there is no such key. */
  settingTag(key: string): Promise<string | null>;
  /** A change of the key waiting for approval, if any. */
  pendingApprovalId(key: string): Promise<string | null>;
  putSetting(
    context: AuditContext,
    key: string,
    token: string,
    value: unknown,
  ): Promise<StoreResult<Row>>;
  listRedirects(query: RedirectQuery): Promise<{ items: Row[]; nextCursor: string | null }>;
  createRedirect(context: AuditContext, input: Row): Promise<StoreResult<Row>>;
  patchRedirect(
    context: AuditContext,
    id: string,
    token: string,
    fields: Row,
  ): Promise<StoreResult<Row>>;
  deleteRedirect(context: AuditContext, id: string, token: string): Promise<StoreResult<null>>;
}

/** A validation refusal: the issues as the API sends them (registry field codes, P-0631). */
const validation = (issues: ContentIssue[]): Refusal => ({
  ok: false,
  code: 'validation',
  errors: fieldErrorsOf(issues),
});

/** P-0853 (TRX-627): the site's `_redirects` is generated at build, so a change queues one. */
const queueRedirect = (tx: Tx, id: string, context: AuditContext) =>
  queuePublishRun(tx, {
    entityType: 'redirects',
    entityId: id,
    version: 1,
    trigger: 'settings',
    startedBy: adminOf(context),
  });

export const postgresCmsSettingsStore = (database: Database): CmsSettingsStore => {
  const db = database.db;
  return {
    async listSettings() {
      const rows = (await db.execute(sql`
        SELECT s.key, s.value, s.version, s.updated_at, s.updated_by,
               (SELECT a.id FROM admin_approvals a
                 WHERE a.action = 'cms.settings.update' AND a.target_id = s.key
                   AND a.status = 'pending' AND a.expires_at > now()
                 ORDER BY a.requested_at DESC LIMIT 1) AS pending_approval_id
          FROM site_settings s ORDER BY s.key`)) as unknown as Row[];
      return rows.map(setting);
    },

    async pendingApprovalId(key) {
      const rows = (await db.execute(sql`
        SELECT a.id::text AS id FROM admin_approvals a
         WHERE a.action = 'cms.settings.update' AND a.target_id = ${key}
           AND a.status = 'pending' AND a.expires_at > now()
         LIMIT 1`)) as unknown as { id: string }[];
      return rows[0]?.id ?? null;
    },

    async settingTag(key) {
      const rows = (await db.execute(
        sql`SELECT version FROM site_settings WHERE key = ${key}`,
      )) as unknown as Row[];
      return rows[0] ? String(rows[0].version) : null;
    },

    putSetting: (context, key, token, value) =>
      run(database, context, async (tx, audit) => {
        if (needsApproval(key))
          refuse({
            ok: false,
            code: 'illegal_state',
            detail: 'This key changes through approval.',
          });
        const checked = checkSetting(key, value);
        if (!checked.ok) refuse(validation(checked.errors));
        const [row] = (await tx.execute(sql`
          SELECT key, value, version FROM site_settings WHERE key = ${key} FOR UPDATE`)) as unknown as Row[];
        if (!row) refuse({ ok: false, code: 'not_found' });
        if (String(row!.version) !== token) {
          refuse({
            ok: false,
            code: 'precondition_failed',
            detail: 'The resource changed since it was read.',
          });
        }
        const next = (checked as { value: unknown }).value;
        const [after] = (await tx.execute(sql`
          UPDATE site_settings SET value = ${JSON.stringify(next)}::jsonb, version = version + 1,
                 updated_by = ${adminOf(context)}::uuid
           WHERE key = ${key}
           RETURNING key, value, version, updated_at, updated_by`)) as unknown as Row[];
        // P-0853 (TRX-627): an applied setting is rebuilt into the site.
        await queuePublishRun(tx, {
          entityType: 'site_settings',
          entityId: key,
          version: Number(after!.version),
          trigger: 'settings',
          startedBy: adminOf(context),
        });
        await audit({
          action: 'cms.settings.update',
          targetType: 'site_settings',
          targetId: key,
          before: { value: row!.value, version: row!.version },
          after: { value: next, version: after!.version },
          plain: ['version'],
        });
        return setting({ ...after!, pending_approval_id: null });
      }),

    async listRedirects(query) {
      const filters: SQL[] = [sql`true`];
      if (query.source) filters.push(sql`source = ${query.source}`);
      if (query.fromPath) filters.push(sql`starts_with(from_path, ${query.fromPath})`);
      if (query.after) {
        filters.push(
          sql`(created_at, id) < (${query.after.createdAt}::timestamptz, ${query.after.id}::uuid)`,
        );
      }
      const rows = (await db.execute(sql`
        SELECT * FROM redirects WHERE ${sql.join(filters, sql` AND `)}
         ORDER BY created_at DESC, id DESC LIMIT ${query.limit + 1}`)) as unknown as Row[];
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(redirect),
        nextCursor:
          rows.length > query.limit && last
            ? Buffer.from(
                JSON.stringify({
                  l: 'redirects',
                  v: [cursorInstant(last.created_at), String(last.id)],
                }),
              ).toString('base64url')
            : null,
      };
    },

    createRedirect: (context, input) =>
      run(database, context, async (tx, audit) => {
        const value = {
          from_path: String(input.from_path),
          to_target: (input.to_target as string | null) ?? null,
          code: Number(input.code),
        };
        const issues = redirectIssues(value);
        if (issues.length > 0) refuse(validation(issues));
        const [row] = (await tx.execute(sql`
          INSERT INTO redirects (from_path, to_target, code, locale, source, expires_at, created_by)
          VALUES (${value.from_path}, ${value.to_target}, ${value.code}, ${(input.locale as string | null) ?? null}::app_locale,
                  'manual', ${(input.expires_at as string | null) ?? null}::timestamptz, ${adminOf(context)}::uuid)
          RETURNING *`)) as unknown as Row[];
        await queueRedirect(tx, String(row!.id), context);
        await audit({
          action: 'cms.redirect.create',
          targetType: 'redirects',
          targetId: String(row!.id),
          after: { from_path: value.from_path, to_target: value.to_target, code: value.code },
          plain: ['from_path', 'to_target', 'code'],
        });
        return redirect(row!);
      }),

    patchRedirect: (context, id, token, fields) =>
      run(database, context, async (tx, audit) => {
        const [row] = (await tx.execute(
          sql`SELECT * FROM redirects WHERE id = ${id}::uuid FOR UPDATE`,
        )) as unknown as Row[];
        if (!row) refuse({ ok: false, code: 'not_found' });
        if (redirectTag(row!) !== token) {
          refuse({
            ok: false,
            code: 'precondition_failed',
            detail: 'The resource changed since it was read.',
          });
        }
        const next = { ...row!, ...fields } as Row;
        const issues = redirectIssues({
          from_path: String(next.from_path),
          to_target: (next.to_target as string | null) ?? null,
          code: Number(next.code),
        });
        if (issues.length > 0) refuse(validation(issues));
        const set = Object.keys(fields).map((f) =>
          f === 'locale'
            ? sql`locale = ${fields.locale as string | null}::app_locale`
            : f === 'expires_at'
              ? sql`expires_at = ${fields.expires_at as string | null}::timestamptz`
              : sql`${sql.identifier(f)} = ${fields[f] as string | number | null}`,
        );
        if (set.length === 0)
          refuse(validation([contentIssue('body', 'empty', 'Nothing to change')]));
        const [after] = (await tx.execute(sql`
          UPDATE redirects SET ${sql.join(set, sql`, `)} WHERE id = ${id}::uuid RETURNING *`)) as unknown as Row[];
        await queueRedirect(tx, id, context);
        await audit({
          action: 'cms.redirect.update',
          targetType: 'redirects',
          targetId: id,
          before: Object.fromEntries(Object.keys(fields).map((f) => [f, row![f] ?? null])),
          after: fields,
          plain: ['to_target', 'code', 'locale', 'expires_at'],
        });
        return redirect(after!);
      }),

    deleteRedirect: (context, id, token) =>
      run(database, context, async (tx, audit) => {
        const [row] = (await tx.execute(
          sql`SELECT * FROM redirects WHERE id = ${id}::uuid FOR UPDATE`,
        )) as unknown as Row[];
        if (!row) refuse({ ok: false, code: 'not_found' });
        if (redirectTag(row!) !== token) {
          refuse({
            ok: false,
            code: 'precondition_failed',
            detail: 'The resource changed since it was read.',
          });
        }
        await tx.execute(sql`DELETE FROM redirects WHERE id = ${id}::uuid`);
        await queueRedirect(tx, id, context);
        await audit({
          action: 'cms.redirect.delete',
          targetType: 'redirects',
          targetId: id,
          before: { from_path: row!.from_path, to_target: row!.to_target, code: row!.code },
          plain: ['from_path', 'to_target', 'code'],
        });
        return null;
      }),
  };
};
