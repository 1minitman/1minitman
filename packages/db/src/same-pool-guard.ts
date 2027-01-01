import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import type postgres from 'postgres';

/**
 * P-1411 / P-1412 (TRX-1186, TRX-1187): a test-mode detector for a query on a pool made while a
 * transaction of that same pool is open in the same async context. Such a query needs a second
 * connection of the pool while the transaction holds one; on a full pool a set of them wait for
 * one another until a limit ends them. Inside a transaction, read on the transaction.
 *
 * Off unless `DB_SAME_POOL_GUARD` is set (the API's and the worker's test runs set it): `throw`
 * fails the query, `log` appends one JSON line per query to `DB_SAME_POOL_LOG` and lets it run.
 * The check runs when a query is executed (awaited) and, in throw mode, also when it is built
 * inside the transaction's context (so it is already rejected). A fragment built on the pool and
 * only interpolated into the transaction's own query never runs, so it fails nothing.
 */
export type SamePoolGuardMode = 'throw' | 'log';

export class SamePoolQueryError extends Error {
  override readonly name = 'SamePoolQueryError';
}

interface OpenTransaction {
  pool: symbol;
  /** Where the transaction was opened, for the log: the query alone may not name its caller. */
  opener: string | undefined;
  /** Set by `outsideTransaction`: a query built here is a second connection on purpose. */
  outside?: true;
}

const open = new AsyncLocalStorage<OpenTransaction>();

// No pool is this store's: nothing inside is counted, and a query built inside stays exempt
// wherever it is awaited (a marker built here and awaited in the attempt, say).
const OUTSIDE: OpenTransaction = { pool: Symbol('outside'), opener: undefined, outside: true };

/**
 * Runs `fn` as if no transaction of any pool were open in this context: a second connection on
 * purpose. For a test's concurrent actor (a request that must wait for a lock the test holds in
 * its own transaction) or a write that must commit outside the caller's transaction (billing.sync's
 * refund marker, P-1405). It needs a free connection like any other, so each use is listed in
 * P-1411's record (TRX-1186).
 */
export const outsideTransaction = <T>(fn: () => T): T => open.run(OUTSIDE, fn);

/** The mode the environment asks for, or null (off). */
export const samePoolGuardMode = (
  env: Record<string, string | undefined> = process.env,
): SamePoolGuardMode | null => {
  const value = env.DB_SAME_POOL_GUARD;
  return value === 'throw' || value === 'log' ? value : null;
};

/** Every method by which postgres.js starts a pending query. */
const EXECUTORS = new Set(['then', 'catch', 'finally', 'execute']);

/**
 * Wraps a postgres.js pool: its transactions (`begin`) mark their async context, and a query on
 * the pool itself (a tagged call, `unsafe`, `file`, `begin`, `reserve`) executed inside a marked
 * context of the same pool is refused or logged.
 */
export const guardSamePool = (
  sql: postgres.Sql,
  mode: SamePoolGuardMode,
  label: string,
  logPath: string | undefined = process.env.DB_SAME_POOL_LOG,
): postgres.Sql => {
  const pool = Symbol(label);
  /**
   * The refusal for a query made here, or null; in log mode it is logged and null. `origin` is the
   * stack where the query was built: a query runs when awaited, often from inside Drizzle, so the
   * stack at that moment may not name the caller.
   */
  const violation = (via: string, origin?: string, text?: string): SamePoolQueryError | null => {
    const store = open.getStore();
    if (store?.pool !== pool) return null;
    const error = new SamePoolQueryError(
      `a query on the ${label} pool (${via}) while a transaction of that pool is open in the same context: read on the transaction instead (P-1412)`,
    );
    if (origin)
      error.stack = `${error.name}: ${error.message}\n${origin.split('\n').slice(1).join('\n')}`;
    if (mode === 'throw') return error;
    if (logPath) {
      appendFileSync(
        logPath,
        `${JSON.stringify({ label, via, text: text?.slice(0, 400), stack: error.stack, opener: store.opener })}\n`,
      );
    }
    return null;
  };
  /**
   * A pending query (a Promise subclass): checked when it runs, in the context of whoever runs it.
   * Its own `then` and `execute` are replaced on the instance, so it stays a real Promise.
   */
  const watch = <Q extends object>(query: Q, via: string, text?: string): Q => {
    const pending = query as Q & Record<string, unknown>;
    const origin = new Error().stack;
    if (open.getStore()?.outside) return query;
    /**
     * A query made inside the transaction's context in throw mode is rejected at once: a waiter
     * that reads the promise's own state (Bun's `expect().rejects`) never calls `then`, and
     * postgres.js settles a query only from its `then`/`catch`/`finally`. The native handler
     * marks the rejection handled, so a fragment that is only interpolated raises nothing.
     */
    const early = mode === 'throw' ? violation(via, origin, text) : null;
    if (early && typeof pending.reject === 'function') {
      (pending.reject as (e: unknown) => void)(early);
      void Promise.prototype.then.call(pending, undefined, () => undefined);
    }
    for (const key of EXECUTORS) {
      const original = pending[key];
      if (typeof original !== 'function') continue;
      Object.defineProperty(pending, key, {
        configurable: true,
        writable: true,
        value(this: unknown, ...args: unknown[]) {
          const refused = early ?? violation(via, origin, text);
          if (refused) {
            if (key === 'execute') throw refused;
            const native = Promise.prototype[key as 'then' | 'catch' | 'finally'] as (
              ...a: unknown[]
            ) => unknown;
            // Already rejected: settle on the instance itself; otherwise on a fresh rejection.
            return native.apply(early ? this : Promise.reject(refused), args);
          }
          return (original as (...a: unknown[]) => unknown).apply(this, args);
        },
      });
    }
    return query;
  };
  return new Proxy(sql, {
    apply(target, thisArg, args: unknown[]) {
      const result = Reflect.apply(target, thisArg, args) as unknown;
      // A tagged call with a template makes a query; `sql(values)` makes a helper, never a query.
      const tagged = Array.isArray(args[0]) && 'raw' in (args[0] as object);
      return tagged && result && typeof result === 'object'
        ? watch(result, 'sql``', (args[0] as string[]).join('$?'))
        : result;
    },
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== 'function') return value;
      const fn = value as (...a: unknown[]) => unknown;
      if (key === 'unsafe' || key === 'file') {
        return (...args: unknown[]) =>
          watch(fn.apply(target, args) as object, String(key), String(args[0]));
      }
      if (key === 'reserve') {
        return (...args: unknown[]) => {
          const refused = violation('reserve');
          return refused ? Promise.reject(refused) : fn.apply(target, args);
        };
      }
      if (key === 'begin') {
        return (...args: unknown[]) => {
          const refused = violation('begin');
          if (refused) return Promise.reject(refused);
          const last = args.length - 1;
          const body = args[last] as (tx: postgres.TransactionSql) => unknown;
          const opener = mode === 'log' ? new Error().stack : undefined;
          args[last] = (tx: postgres.TransactionSql) => open.run({ pool, opener }, () => body(tx));
          return fn.apply(target, args);
        };
      }
      return fn.bind(target);
    },
  });
};
