import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

/**
 * Which API surface or program a pool serves. It decides which transaction helper may use the
 * pool: `member` connects as `app_api` (row-level security applies), `admin` as `app_admin_api`
 * and `worker` as `app_worker` (both bypass row-level security) [TR §10.3].
 */
export type DatabaseSurface = 'member' | 'admin' | 'worker';

export interface DatabaseOptions {
  /** Connection string. Use the pooled URL at runtime (Neon pooler in production). */
  url: string;
  /** The surface this pool serves; checked by `withMemberTx`, `withAdminTx` and `withWorkerTx`. */
  surface: DatabaseSurface;
  /**
   * The deployment environment (`APP_ENV`). A hosted database carries its environment as its
   * `app_environment` row (TRX-187, migration 0042), which `app_env()` reads first and no login
   * can change. The transaction helpers fall back to this value only when there is neither row
   * nor session setting (local and test databases), and `assertAppEnv` refuses to start when
   * the row names another environment, or any environment but `local` has no row (P-1132).
   */
  appEnv: string;
  /** Maximum connections held by this process. */
  max?: number;
  /** Shown in pg_stat_activity, e.g. "api" or "worker". */
  applicationName?: string;
  /**
   * Wraps the raw client before Drizzle sees it, so every query of the pool passes through it.
   * The API passes its tracer here (MOD-00-API-09): each query becomes a span of the request.
   */
  instrument?: (sql: postgres.Sql) => postgres.Sql;
}

/**
 * Opens a connection pool and returns the Drizzle database plus the raw client.
 * Every connection runs in UTC: the schema assumes it (schema.sql preamble).
 */
export const createDatabase = ({
  url,
  surface,
  appEnv,
  max = 10,
  applicationName = '1minitman',
  instrument,
}: DatabaseOptions) => {
  if (!appEnv) throw new Error('createDatabase: appEnv is required (APP_ENV)');
  const raw = postgres(url, {
    max,
    // Startup parameters. `app.env` is deliberately not one: it is a per-login role setting
    // (TRX-056), and transaction-mode poolers refuse custom startup parameters.
    connection: { application_name: applicationName, TimeZone: 'UTC' },
    // Schema NOTICEs are noise at runtime.
    onnotice: () => {},
  });
  const sql = instrument ? instrument(raw) : raw;
  return {
    db: drizzle(sql),
    sql,
    surface,
    appEnv,
    close: () => sql.end({ timeout: 5 }),
  };
};

export type Database = ReturnType<typeof createDatabase>;
export type Db = Database['db'];

/** Raised at start-up when production runs against a database that does not report production. */
export class AppEnvMismatchError extends Error {
  override readonly name = 'AppEnvMismatchError';
}

/** What `app_env()` reports when `APP_ENV` is this value: `local` is the database's development. */
const expectedRow = (appEnv: string) => (appEnv === 'local' ? 'development' : appEnv);

/**
 * Start-up check (TRX-056, amended by TRX-187; GAP-MOD00-45). The database's environment is its
 * `app_environment` row, which only the migration role writes (migration 0042). When the row is
 * there, `APP_ENV` must match it in every environment (`local` matching `development`), so a
 * production build never runs on a staging database or the other way round. Production also needs
 * the row: without it four-eyes enforcement would rest on a setting a login can change. Local and
 * test databases have no row and are not checked otherwise. Returns what `app_env()` reports.
 * Runs on any postgres.js client or transaction (`checkAppEnv`), or on a pool (`assertAppEnv`).
 */
export const checkAppEnv = async (
  sql: postgres.Sql | postgres.TransactionSql,
  appEnv: string,
  surface: DatabaseSurface,
): Promise<string> => {
  const [row] = await sql<{ env: string; marker: string | null }[]>`
    SELECT app_env() AS env, (SELECT env FROM public.app_environment) AS marker`;
  const reported = row?.env ?? '';
  const marker = row?.marker ?? null;
  if (marker !== null && marker !== expectedRow(appEnv)) {
    throw new AppEnvMismatchError(
      `APP_ENV is ${appEnv} but the ${surface} database is marked ${marker} (app_environment); refusing to start against another environment's database`,
    );
  }
  // P-1132 (TRX-906, P-1130 H2): every deployed environment, not only production. A dev, demo or
  // staging process against an unmarked database cannot tell it is not another environment's.
  // `local` and its row name `development` (the CLI's --env takes the reported name) are local.
  if (marker === null && expectedRow(appEnv) !== 'development') {
    throw new AppEnvMismatchError(
      `APP_ENV is ${appEnv} but the ${surface} database has no app_environment row; the owner sets it once as the migration role (infra/README.md)`,
    );
  }
  return reported;
};

/** `checkAppEnv` on a pool, with the pool's own `APP_ENV` and surface. */
export const assertAppEnv = (database: Database): Promise<string> =>
  checkAppEnv(database.sql, database.appEnv, database.surface);
