import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { translate } from '@1minitman/i18n';
import { sql, type SQL } from 'drizzle-orm';
import type { AuditContext } from '../../admin-access';
import {
  compareVersions,
  decodeCursor,
  isWindowInForce,
  PREVIEW_WINDOW_DAYS,
  versionPreview,
  type VersionPreview,
} from '../domain/config-admin';
import {
  adminOf,
  audited,
  iso,
  notifySuperAdmins,
  page,
  stop,
  type ListQuery,
  type Page,
  type Result,
  type Row,
} from './admin-sql';

export type { Refusal, Result } from './admin-sql';

// The admin config reads and the writes that need no approval (MOD-02-API-05; TRX-133): the kill
// switch turned off (rule 7, GAP-MOD02-19), member overrides (GAP-MOD02-22), app versions (rule
// 9) and ending a maintenance window (TRX-028). Each write is one audited transaction.

/** The SSE event after a committed flag or config change (plan §4.2). */
export const CONFIG_CHANGED_EVENT = 'config.changed';
/** The bell row of a kill: the super admins' retrospective review item (GAP-MOD02-19). */
export const FLAG_KILL_NOTIFICATION = 'config.flag.kill';

/** A flag's `ETag`: its `updated_at` in whole microseconds, as `packages/db` `versionToken`. */
const FLAG_ETAG = sql`((extract(epoch from f.updated_at) * 1000000)::bigint)::text`;
const FLAG_COLUMNS = sql`${FLAG_ETAG} AS etag, f.key, f.description, f.enabled, f.rollout_percent, f.rules,
  f.is_kill_switch, f.updated_by, f.updated_at,
  (SELECT count(*)::int FROM feature_flag_overrides o WHERE o.flag_key = f.key) AS overrides_count`;
const REMOTE_COLUMNS = sql`key, value, value_type, description, is_public, source_ref, version,
  permission_key, min_value::float8 AS min_value, max_value::float8 AS max_value, unit, group_key,
  updated_by, updated_at`;
const VERSION_COLUMNS = sql`v.id, v.platform::text AS platform, v.min_supported, v.latest,
  v.store_url, v.release_notes_key, v.runtime_version, v.effective_at,
  v.download_mb::float8 AS download_mb, v.min_os_version, v.created_by, v.created_at,
  v.id = (SELECT c.id FROM app_versions c WHERE c.platform = v.platform AND c.effective_at <= now()
          ORDER BY c.effective_at DESC, c.created_at DESC, c.id DESC LIMIT 1) AS is_current`;
const WINDOW_COLUMNS = sql`id, kind::text AS kind, platforms::text[] AS platforms, starts_at,
  ends_at, message_key, status_page_url, read_only, approval_id, created_by, created_at,
  cancelled_at`;

export const flagOut = ({ etag: _etag, ...row }: Row) => ({
  ...row,
  updated_at: iso(row.updated_at),
});
export const remoteOut = (row: Row) => ({ ...row, updated_at: iso(row.updated_at) });
const versionOut = (row: Row) => ({
  ...row,
  effective_at: iso(row.effective_at),
  created_at: iso(row.created_at),
});
export const windowOut = (row: Row, now = new Date()) => ({
  ...row,
  starts_at: iso(row.starts_at),
  ends_at: iso(row.ends_at),
  created_at: iso(row.created_at),
  cancelled_at: iso(row.cancelled_at),
  is_active: isWindowInForce(
    {
      starts_at: new Date(row.starts_at as string),
      ends_at: row.ends_at ? new Date(row.ends_at as string) : null,
      cancelled_at: row.cancelled_at ? new Date(row.cancelled_at as string) : null,
    },
    now,
  ),
});
const overrideOut = (row: Row) => ({ ...row, created_at: iso(row.created_at) });

export interface ConfigAdminRepository {
  listFlags(query: ListQuery): Promise<Page<Row>>;
  /** The flag and its `ETag`. */
  getFlag(key: string): Promise<{ flag: Row; etag: string } | null>;
  /** Rule 7: turns an enabled kill switch off at once; audits `config.flag.kill` and leaves
   * each active super admin a review item. Returns the flag and the admins to tell. */
  killFlag(
    context: AuditContext,
    key: string,
    etag: string,
  ): Promise<Result<{ flag: Row; etag: string; superAdmins: string[] }>>;
  listOverrides(key: string, query: ListQuery): Promise<Page<Row> | null>;
  putOverride(
    context: AuditContext,
    key: string,
    userId: string,
    enabled: boolean,
  ): Promise<Result<Row>>;
  deleteOverride(context: AuditContext, key: string, userId: string): Promise<Result<null>>;
  listRemote(query: ListQuery & { group?: string | undefined }): Promise<Page<Row>>;
  getRemote(key: string): Promise<Row | null>;
  listVersions(query: ListQuery): Promise<Page<Row>>;
  preview(platform: string, minSupported: string, latest: string): Promise<VersionPreview>;
  createVersion(context: AuditContext, values: Row): Promise<Result<Row>>;
  listWindows(query: ListQuery): Promise<Page<Row>>;
  /** P-1015: the windows in force now (rule 11), with only what the console banner shows. */
  listLiveWindows(): Promise<
    { id: string; platforms: string[]; ends_at: string | null; read_only: boolean }[]
  >;
  cancelWindow(context: AuditContext, id: string): Promise<Result<Row>>;
}

export const createConfigAdminRepository = (database: Database): ConfigAdminRepository => {
  const read = async (query: SQL): Promise<Row[]> =>
    (await database.db.execute(query)) as unknown as Row[];
  const run = audited(database);
  const countDevices = async (tx: Tx | Database['db'], platform: string) =>
    (await tx.execute(sql`
      SELECT app_version, count(*)::int AS devices FROM devices
       WHERE platform = ${platform}::platform_t AND revoked_at IS NULL
         AND last_seen_at >= now() - make_interval(days => ${PREVIEW_WINDOW_DAYS})
       GROUP BY app_version`)) as unknown as { app_version: string | null; devices: number }[];

  return {
    async listFlags({ limit, cursor }) {
      const after = cursor ? decodeCursor('flags', 1, cursor) : null;
      const rows = await read(sql`
        SELECT ${FLAG_COLUMNS} FROM feature_flags f
         ${after ? sql`WHERE f.key > ${String(after[0])}` : sql``}
         ORDER BY f.key LIMIT ${limit + 1}`);
      return page('flags', rows, limit, (row) => [row.key as string], flagOut);
    },

    async getFlag(key) {
      const [row] = await read(
        sql`SELECT ${FLAG_COLUMNS} FROM feature_flags f WHERE f.key = ${key}`,
      );
      return row ? { flag: flagOut(row), etag: row.etag as string } : null;
    },

    killFlag: (context, key, etag) =>
      run(context, async (tx, audit) => {
        const [before] = (await tx.execute(sql`
          SELECT f.key, f.enabled, f.is_kill_switch, ${FLAG_ETAG} AS etag FROM feature_flags f
           WHERE f.key = ${key} FOR UPDATE`)) as unknown as Row[];
        if (!before) return stop('not_found');
        if (before.etag !== etag) {
          return stop('precondition_failed', { detail: 'The flag changed since it was read.' });
        }
        if (!before.is_kill_switch || !before.enabled) {
          return stop('illegal_state', {
            detail: 'only an enabled kill switch is turned off at once',
          });
        }
        await tx.execute(sql`
          UPDATE feature_flags SET enabled = false, updated_by = ${adminOf(context)}::uuid
           WHERE key = ${key}`);
        await audit({
          action: 'config.flag.kill',
          targetType: 'feature_flags',
          targetId: key,
          before: { enabled: true },
          after: { enabled: false },
          plain: ['enabled'],
        });
        const superAdmins = await notifySuperAdmins(tx, {
          type: FLAG_KILL_NOTIFICATION,
          title: (translate('en', 'admin.config.notification.flag_killed') as string).replace(
            '{flag}',
            key,
          ),
          body: context.reason ?? null,
          link: ADMIN_NOTICE_LINKS.flag(key),
          dedupeKey: `flag-kill:${key}`,
        });
        const [flag] = (await tx.execute(
          sql`SELECT ${FLAG_COLUMNS} FROM feature_flags f WHERE f.key = ${key}`,
        )) as unknown as Row[];
        return { flag: flagOut(flag!), etag: flag!.etag as string, superAdmins };
      }),

    async listOverrides(key, { limit, cursor }) {
      const [flag] = await read(sql`SELECT 1 FROM feature_flags WHERE key = ${key}`);
      if (!flag) return null;
      const after = cursor ? decodeCursor(`overrides:${key}`, 1, cursor) : null;
      const rows = await read(sql`
        SELECT flag_key, user_id, enabled, reason, created_at FROM feature_flag_overrides
         WHERE flag_key = ${key} ${after ? sql`AND user_id > ${String(after[0])}::uuid` : sql``}
         ORDER BY user_id LIMIT ${limit + 1}`);
      return page(`overrides:${key}`, rows, limit, (row) => [row.user_id as string], overrideOut);
    },

    putOverride: (context, key, userId, enabled) =>
      run(context, async (tx, audit) => {
        const [flag] = (await tx.execute(
          sql`SELECT 1 FROM feature_flags WHERE key = ${key} FOR SHARE`,
        )) as unknown as Row[];
        if (!flag) return stop('not_found', { detail: 'no such flag' });
        const [user] = (await tx.execute(
          sql`SELECT 1 FROM users WHERE id = ${userId}::uuid`,
        )) as unknown as Row[];
        if (!user) return stop('not_found', { detail: 'no such member' });
        const [before] = (await tx.execute(sql`
          SELECT enabled FROM feature_flag_overrides
           WHERE flag_key = ${key} AND user_id = ${userId}::uuid FOR UPDATE`)) as unknown as Row[];
        const [row] = (await tx.execute(sql`
          INSERT INTO feature_flag_overrides (flag_key, user_id, enabled, reason)
          VALUES (${key}, ${userId}::uuid, ${enabled}, ${context.reason ?? null})
          ON CONFLICT (flag_key, user_id)
          DO UPDATE SET enabled = EXCLUDED.enabled, reason = EXCLUDED.reason
          RETURNING flag_key, user_id, enabled, reason, created_at`)) as unknown as Row[];
        await audit({
          action: 'config.flag_override.set',
          targetType: 'feature_flag_overrides',
          targetId: `${key}/${userId}`,
          before: before ?? null,
          after: { enabled },
          plain: ['enabled'],
        });
        return overrideOut(row!);
      }),

    deleteOverride: (context, key, userId) =>
      run(context, async (tx, audit) => {
        const [before] = (await tx.execute(sql`
          DELETE FROM feature_flag_overrides WHERE flag_key = ${key} AND user_id = ${userId}::uuid
          RETURNING enabled`)) as unknown as Row[];
        if (!before) return stop('not_found');
        await audit({
          action: 'config.flag_override.delete',
          targetType: 'feature_flag_overrides',
          targetId: `${key}/${userId}`,
          before,
          after: null,
          plain: ['enabled'],
        });
        return null;
      }),

    async listRemote({ limit, cursor, group }) {
      const list = `remote:${group ?? ''}`;
      const after = cursor ? decodeCursor(list, 1, cursor) : null;
      const filters = [
        ...(group ? [sql`group_key = ${group}`] : []),
        ...(after ? [sql`key > ${String(after[0])}`] : []),
      ];
      const rows = await read(sql`
        SELECT ${REMOTE_COLUMNS} FROM remote_config
         ${filters.length ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``}
         ORDER BY key LIMIT ${limit + 1}`);
      return page(list, rows, limit, (row) => [row.key as string], remoteOut);
    },

    async getRemote(key) {
      const [row] = await read(sql`SELECT ${REMOTE_COLUMNS} FROM remote_config WHERE key = ${key}`);
      return row ? remoteOut(row) : null;
    },

    async listVersions({ limit, cursor }) {
      const after = cursor ? decodeCursor('app-versions', 2, cursor) : null;
      const rows = await read(sql`
        SELECT ${VERSION_COLUMNS} FROM app_versions v
         ${
           after
             ? sql`WHERE (v.effective_at, v.id) < (${String(after[0])}::timestamptz, ${String(after[1])}::uuid)`
             : sql``
         }
         ORDER BY v.effective_at DESC, v.id DESC LIMIT ${limit + 1}`);
      return page(
        'app-versions',
        rows,
        limit,
        (row) => [iso(row.effective_at) ?? '', row.id as string],
        versionOut,
      );
    },

    async preview(platform, minSupported, latest) {
      return versionPreview(await countDevices(database.db, platform), minSupported, latest);
    },

    createVersion: (context, values) =>
      run(context, async (tx, audit) => {
        if (compareVersions(values.latest as string, values.min_supported as string) < 0) {
          return stop('validation', {
            errors: [
              { path: 'latest', code: 'invalid_format', message: 'latest is below min_supported' },
            ],
          });
        }
        const [created] = (await tx.execute(sql`
          INSERT INTO app_versions (platform, min_supported, latest, store_url, release_notes_key,
                                    runtime_version, effective_at, download_mb, min_os_version,
                                    created_by)
          VALUES (${values.platform as string}::platform_t, ${values.min_supported as string},
                  ${values.latest as string}, ${values.store_url as string},
                  ${(values.release_notes_key as string | undefined) ?? null},
                  ${(values.runtime_version as string | undefined) ?? null},
                  coalesce(${(values.effective_at as string | undefined) ?? null}::timestamptz, now()),
                  ${(values.download_mb as number | undefined) ?? null},
                  ${(values.min_os_version as string | undefined) ?? null},
                  ${adminOf(context)}::uuid)
          RETURNING id`)) as unknown as { id: string }[];
        const [row] = (await tx.execute(
          sql`SELECT ${VERSION_COLUMNS} FROM app_versions v WHERE v.id = ${created!.id}::uuid`,
        )) as unknown as Row[];
        await audit({
          action: 'config.app_version.create',
          targetType: 'app_versions',
          targetId: created!.id,
          before: null,
          after: {
            platform: row!.platform,
            min_supported: row!.min_supported,
            latest: row!.latest,
            effective_at: iso(row!.effective_at),
          },
          plain: ['platform', 'min_supported', 'latest', 'effective_at'],
        });
        return versionOut(row!);
      }),

    async listWindows({ limit, cursor }) {
      const after = cursor ? decodeCursor('maintenance', 2, cursor) : null;
      const rows = await read(sql`
        SELECT ${WINDOW_COLUMNS} FROM maintenance_windows
         ${
           after
             ? sql`WHERE (starts_at, id) < (${String(after[0])}::timestamptz, ${String(after[1])}::uuid)`
             : sql``
         }
         ORDER BY starts_at DESC, id DESC LIMIT ${limit + 1}`);
      const now = new Date();
      return page(
        'maintenance',
        rows,
        limit,
        (row) => [iso(row.starts_at) ?? '', row.id as string],
        (row) => windowOut(row, now),
      );
    },

    async listLiveWindows() {
      // The SQL narrows to the candidates; `isWindowInForce` (rule 11) decides, as `is_active` does.
      const rows = await read(sql`
        SELECT ${WINDOW_COLUMNS} FROM maintenance_windows
         WHERE cancelled_at IS NULL AND starts_at <= now() AND (ends_at IS NULL OR ends_at > now())
         ORDER BY starts_at DESC, id DESC LIMIT 20`);
      const now = new Date();
      return rows
        .filter((row) => windowOut(row, now).is_active)
        .map((row) => ({
          id: row.id as string,
          platforms: row.platforms as string[],
          ends_at: iso(row.ends_at) ?? null,
          read_only: row.read_only as boolean,
        }));
    },

    cancelWindow: (context, id) =>
      run(context, async (tx, audit) => {
        const [before] = (await tx.execute(sql`
          SELECT ${WINDOW_COLUMNS} FROM maintenance_windows WHERE id = ${id}::uuid FOR UPDATE`)) as unknown as Row[];
        if (!before) return stop('not_found');
        const ended = before.ends_at !== null && new Date(before.ends_at as string) <= new Date();
        if (before.cancelled_at !== null || ended) {
          return stop('illegal_state', { detail: 'the window is already over' });
        }
        const [after] = (await tx.execute(sql`
          UPDATE maintenance_windows SET cancelled_at = now() WHERE id = ${id}::uuid
          RETURNING ${WINDOW_COLUMNS}`)) as unknown as Row[];
        await audit({
          action: 'config.maintenance.cancel',
          targetType: 'maintenance_windows',
          targetId: id,
          before: { cancelled_at: null },
          after: { cancelled_at: iso(after!.cancelled_at) },
          plain: ['cancelled_at'],
        });
        return windowOut(after!);
      }),
  };
};
