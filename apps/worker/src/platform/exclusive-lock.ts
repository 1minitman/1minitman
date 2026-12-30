import postgres from 'postgres';

// P-1286 (TRX-1060, GAP-MOD16-48): jobs that must never run at the same time, as each other or as
// themselves (a retry racing a new run, two worker replicas). pg-boss cannot give this: a queue's
// policy cannot change after it is created, and a singleton queue would not exclude another queue.
// So an exclusive attempt runs under a PostgreSQL session advisory lock, one per group, held for
// the whole attempt and released in `finally`; a dropped connection releases it on the server.
//
// A session lock needs one backend for its whole life, so it is taken on a dedicated connection to
// the database's direct host (QUEUE_DATABASE_URL, as P-1248's listener), never through a
// transaction-mode pooler, where the lock and the next statement can land on different backends
// and the lock means nothing or leaks (coordinator, 30 Dec 2026). On a pooled URL the worker still
// starts, but the group's jobs never run: each attempt fails at once, without retry, as
// `exclusive_lock_unavailable` and raises `job.failed` (coordinator, 30 Dec 2026). A wrong value
// stops only the jobs that need the lock, and they never run unprotected.

/** The groups of jobs that exclude each other. */
export const EXCLUSIVE_GROUPS = ['data-destruction'] as const;
export type ExclusiveGroup = (typeof EXCLUSIVE_GROUPS)[number];

/** The advisory lock key of a group: `hashtext` of this text, as the receipts job keys its own. */
export const exclusiveLockKey = (group: ExclusiveGroup) => `worker:${group}`;

/** Another attempt of the group holds the lock. Retried by the queue; not an error to report. */
export class ExclusiveBusyError extends Error {
  override readonly name = 'ExclusiveBusyError';
  constructor(readonly group: ExclusiveGroup) {
    super(`another ${group} job is running`);
  }
}

/**
 * The lock's session died during the run, so the server has freed the lock and another attempt
 * may already hold it. Retried by the queue like any failure, and reported.
 */
export class ExclusiveLockLostError extends Error {
  override readonly name = 'ExclusiveLockLostError';
  constructor(readonly group: ExclusiveGroup) {
    super(`the ${group} lock was lost during the run`);
  }
}

/** The lock cannot be taken on this worker's URL. Never retried: the setting must change. */
export class ExclusiveLockUnavailableError extends Error {
  override readonly name = 'ExclusiveLockUnavailableError';
  readonly code = 'exclusive_lock_unavailable';
  constructor(
    readonly group: ExclusiveGroup,
    readonly reason: string,
  ) {
    super(`${group} jobs cannot run: ${reason}`);
  }
}

/** Why a pooled URL cannot hold the lock, as logged at start and on each refused attempt. */
export const POOLED_LOCK_URL_REASON =
  'QUEUE_DATABASE_URL goes through a connection pooler; exclusive jobs need the direct database host';

/**
 * Whether a URL goes through a connection pooler: Neon's pooler host (`-pooler` in the first
 * label), PgBouncer's usual port 6432, or a `pgbouncer` flag in the query. Fails closed on a URL
 * that does not parse.
 */
export const isPooledDatabaseUrl = (raw: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return true;
  }
  return (
    (url.hostname.split('.')[0] ?? '').endsWith('-pooler') ||
    url.port === '6432' ||
    url.searchParams.has('pgbouncer')
  );
};

export interface ExclusiveLock {
  /**
   * Runs `work` while holding the group's lock; throws ExclusiveBusyError when it is held, and
   * ExclusiveLockUnavailableError, without running `work`, when the lock cannot be taken here.
   * `work` gets `lockAlive`, to call between its batches: it throws ExclusiveLockLostError once the
   * lock's session has died, so an overlap lasts one batch at most.
   */
  run<T>(group: ExclusiveGroup, work: (lockAlive: () => Promise<void>) => Promise<T>): Promise<T>;
  /** Set when no group's lock can be taken (a pooled URL): why. */
  readonly unavailable?: string;
  close(): Promise<void>;
}

/**
 * Exclusive locks, each run on its own connection to `url` (the direct host): the lock is taken
 * there and released by ending that session, never by a query on a connection that may already be
 * gone (the driver can fail such a write outside any caller's reach). A run is daily, so one
 * connection per run costs nothing; the open ones are ended at shutdown.
 */
export const createExclusiveLock = (options: {
  url: string;
  applicationName?: string;
}): ExclusiveLock => {
  if (isPooledDatabaseUrl(options.url)) {
    const unavailable = POOLED_LOCK_URL_REASON;
    return {
      unavailable,
      run: (group) => Promise.reject(new ExclusiveLockUnavailableError(group, unavailable)),
      close: () => Promise.resolve(),
    };
  }
  const open = new Set<postgres.Sql>();
  const end = async (session: postgres.Sql) => {
    open.delete(session);
    // Ending the session releases the lock on the server; a session already dropped has.
    try {
      await session.end({ timeout: 5 });
    } catch {
      // Already gone: nothing to release.
    }
  };
  return {
    async run(group, work) {
      const session = postgres(options.url, {
        max: 1,
        connection: { application_name: options.applicationName ?? 'worker-exclusive' },
      });
      open.add(session);
      try {
        const [row] = await session<{ held: boolean; pid: number }[]>`
          SELECT pg_try_advisory_lock(hashtext(${exclusiveLockKey(group)})) AS held,
                 pg_backend_pid() AS pid`;
        if (!row?.held) throw new ExclusiveBusyError(group);
        const holder = row.pid;
        // The driver reconnects a dropped session on the next query, so a plain `SELECT 1` would
        // pass on a new backend that holds nothing: the lock is alive while the backend is the one
        // that took it.
        const lockAlive = async () => {
          const [now] = await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`.catch(
            () => [],
          );
          if (now?.pid !== holder) throw new ExclusiveLockLostError(group);
        };
        return await work(lockAlive);
      } finally {
        await end(session);
      }
    },
    async close() {
      await Promise.all([...open].map(end));
    },
  };
};
