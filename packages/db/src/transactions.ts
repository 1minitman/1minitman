import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import type { Database, DatabaseSurface, Db } from './client';

/** The transaction handle passed to the callback of every helper below. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Raised when a helper is used on the wrong pool or with an unusable member id. Fails closed. */
export class TransactionContextError extends Error {
  override readonly name = 'TransactionContextError';
}

const requireSurface = (database: Database, expected: DatabaseSurface, helper: string) => {
  if (database.surface !== expected) {
    throw new TransactionContextError(
      `${helper} needs the ${expected} pool, got the ${database.surface} pool`,
    );
  }
};

/**
 * `set_config('app.env', …, true)` that keeps the session's value and falls back to `APP_ENV` only
 * when there is none, as on local and test databases. A hosted database's `app_environment` row
 * (TRX-187) wins over both: `app_env()` reads it first.
 */
const appEnvFallback = (database: Database) =>
  sql`set_config('app.env', COALESCE(NULLIF(current_setting('app.env', true), ''), ${database.appEnv}), true)`;

/**
 * The pool's statement limit for this transaction only (P-1144, TRX-918): `true` makes it local, so
 * it ends with the transaction and never reaches the next request through a pooler.
 */
const statementTimeout = (database: Database) =>
  sql`set_config('statement_timeout', ${String(database.statementTimeoutMs)}, true)`;

/**
 * The same limit for a transaction left idle (P-1390, TRX-1165; coordinator, 1 Jan 2027): a
 * transaction that waits on the app instead of the database (a stalled await, a request that timed
 * out, a second pool connection it cannot get) is ended by the server once it has been idle this
 * long, so it cannot keep its row and advisory locks while everything behind it waits.
 * `statement_timeout` does not cover it: no statement is running. Transaction-local, as above.
 */
const idleTimeout = (database: Database) =>
  sql`set_config('idle_in_transaction_session_timeout', ${String(database.statementTimeoutMs)}, true)`;

/** The margin `idleAllowanceMs` adds over the outside work's own worst case. */
export const IDLE_MARGIN_MS = 5_000;

/**
 * How long a transaction may stay idle while it waits on outside work inside it: `calls` calls of
 * at most `perCallMs` each, one after another, plus a margin (P-1390).
 */
export const idleAllowanceMs = (perCallMs: number, calls = 1): number =>
  perCallMs * Math.max(1, Math.ceil(calls)) + IDLE_MARGIN_MS;

/**
 * Lets this one transaction stay idle longer than its pool's limit, because it waits on named
 * outside work (a vendor call, R2, Redis, KMS, another pool) before it commits (P-1390, TRX-1165;
 * coordinator, 1 Jan 2027). Each use says why; moving that work out of the transaction is the
 * better fix, and each site has a follow-up task for it. Transaction-local: it ends with the
 * transaction.
 */
export const allowIdle = async (tx: Tx, ms: number, reason: string): Promise<void> => {
  if (!Number.isInteger(ms) || ms < 1) {
    throw new TransactionContextError('allowIdle needs a whole number of milliseconds');
  }
  if (reason.trim().length === 0) throw new TransactionContextError('allowIdle needs a reason');
  await tx.execute(
    sql`SELECT set_config('idle_in_transaction_session_timeout', ${String(ms)}, true)`,
  );
};

/**
 * `allowIdle` for a postgres.js transaction (`database.sql.begin`), as the worker opens them
 * (P-1397, TRX-1172): the same checks and the same transaction-local setting.
 */
export const allowIdleSql = async (
  tx: postgres.TransactionSql,
  ms: number,
  reason: string,
): Promise<void> => {
  if (!Number.isInteger(ms) || ms < 1) {
    throw new TransactionContextError('allowIdle needs a whole number of milliseconds');
  }
  if (reason.trim().length === 0) throw new TransactionContextError('allowIdle needs a reason');
  await tx`SELECT set_config('idle_in_transaction_session_timeout', ${String(ms)}, true)`;
};

/**
 * One member transaction on the `app_api` pool [TR §8.1], [1MM-DB-05 §4.1].
 *
 * The first statement is `SELECT set_config('app.user_id', $1, true)` (TRX-033): the id is a bound
 * parameter and the setting is transaction-local, so it never leaks to the next request through a
 * transaction-mode pooler. `app.env` is set for the transaction from `APP_ENV` only when the session
 * has no value: on hosted logins the role setting (TRX-056) wins. Row-level security then confines every query
 * in `fn` to that member. The id must come from the verified access token, never from the request.
 */
export const withMemberTx = async <T>(
  database: Database,
  memberId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> => {
  requireSurface(database, 'member', 'withMemberTx');
  if (typeof memberId !== 'string' || !UUID.test(memberId)) {
    throw new TransactionContextError('withMemberTx needs a member id in UUID form');
  }
  return database.db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('app.user_id', ${memberId}, true), ${appEnvFallback(database)}, ${statementTimeout(database)}, ${idleTimeout(database)}`,
    );
    return fn(tx);
  });
};

/**
 * A transaction on a pool that bypasses row-level security. The member context is cleared for the
 * transaction so nothing can depend on a stray `app.user_id`; `app.env` is set as for members.
 */
const withBypassTx = <T>(database: Database, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  database.db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('app.user_id', '', true), ${appEnvFallback(database)}, ${statementTimeout(database)}, ${idleTimeout(database)}`,
    );
    return fn(tx);
  });

/**
 * One admin transaction on the `app_admin_api` pool (`ADMIN_DATABASE_URL`). Row-level security is
 * bypassed: the permission check and the audit insert, written in this same transaction, are the
 * protection [1MM-DB-05 §11].
 */
export const withAdminTx = async <T>(
  database: Database,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> => {
  requireSurface(database, 'admin', 'withAdminTx');
  return withBypassTx(database, fn);
};

/** One worker transaction on the `app_worker` pool (`WORKER_DATABASE_URL`). */
export const withWorkerTx = async <T>(
  database: Database,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> => {
  requireSurface(database, 'worker', 'withWorkerTx');
  return withBypassTx(database, fn);
};
