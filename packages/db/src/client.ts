import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { guardSamePool, samePoolGuardMode } from './same-pool-guard';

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
   * the row names another environment, or production has no row.
   */
  appEnv: string;
  /** Maximum connections held by this process. */
  max?: number;
  /** Shown in pg_stat_activity, e.g. "api" or "worker". */
  applicationName?: string;
  /**
   * The longest one statement may run inside this pool's transaction helpers, in milliseconds
   * (P-1144, TRX-918). Defaults by surface (`STATEMENT_TIMEOUT_MS`). It is set per transaction
   * with `set_config(…, true)`, never as a start-up parameter: Neon's transaction-mode pooler
   * refuses those, and a session `SET` would leak to the next request [1MM-DB-05 §3].
   */
  statementTimeoutMs?: number;
  /**
   * Wraps the raw client before Drizzle sees it, so every query of the pool passes through it.
   * The API passes its tracer here (MOD-00-API-09): each query becomes a span of the request.
   */
  instrument?: (sql: postgres.Sql) => postgres.Sql;
}

/**
 * The statement limit per surface (P-1144, TRX-918; coordinator ruling, 27 Dec 2026): a member
 * request never waits on one query longer than 5 s (the deck's budget is 300 ms; P-1137 found a
 * 28 s deck query holding a pool connection after its client had gone); admin reads get 15 s; the
 * worker's batch jobs 120 s, a guard against a runaway rather than a budget. Migrations do not use
 * the helpers and are not limited.
 */
export const STATEMENT_TIMEOUT_MS: Readonly<Record<DatabaseSurface, number>> = {
  member: 5_000,
  admin: 15_000,
  worker: 120_000,
};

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
  statementTimeoutMs = STATEMENT_TIMEOUT_MS[surface],
}: DatabaseOptions) => {
  if (!appEnv) throw new Error('createDatabase: appEnv is required (APP_ENV)');
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 1) {
    throw new Error('createDatabase: statementTimeoutMs must be a whole number of milliseconds');
  }
  const raw = postgres(url, {
    max,
    // Startup parameters. `app.env` is deliberately not one: it is a per-login role setting
    // (TRX-056), and transaction-mode poolers refuse custom startup parameters.
    connection: { application_name: applicationName, TimeZone: 'UTC' },
    // Schema NOTICEs are noise at runtime.
    onnotice: () => {},
  });
  // P-1412 (TRX-1187): in the test runs only, a query on this pool inside one of its own
  // transactions is refused (`same-pool-guard.ts`).
  const guard = samePoolGuardMode();
  const guarded = guard ? guardSamePool(raw, guard, `${surface}:${applicationName}`) : raw;
  const sql = instrument ? instrument(guarded) : guarded;
  return {
    db: drizzle(sql),
    sql,
    surface,
    appEnv,
    statementTimeoutMs,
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
  if (marker === null && appEnv === 'production') {
    throw new AppEnvMismatchError(
      `APP_ENV is production but the ${surface} database has no app_environment row; the owner sets it once as the migration role (infra/README.md)`,
    );
  }
  return reported;
};

/** `checkAppEnv` on a pool, with the pool's own `APP_ENV` and surface. */
export const assertAppEnv = (database: Database): Promise<string> =>
  checkAppEnv(database.sql, database.appEnv, database.surface);
