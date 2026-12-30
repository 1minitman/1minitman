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
// and the lock means nothing or leaks (coordinator, 30 Dec 2026). A pooled URL is refused.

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

/** The URL cannot carry a session lock. */
export class PooledLockUrlError extends Error {
  override readonly name = 'PooledLockUrlError';
}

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
  /** Runs `work` while holding the group's lock; throws ExclusiveBusyError when it is held. */
  run<T>(group: ExclusiveGroup, work: () => Promise<T>): Promise<T>;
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
    throw new PooledLockUrlError(
      'exclusive jobs take a session lock: give them the direct database host (QUEUE_DATABASE_URL), not a pooler',
    );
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
        const [row] = await session<{ held: boolean }[]>`
          SELECT pg_try_advisory_lock(hashtext(${exclusiveLockKey(group)})) AS held`;
        if (!row?.held) throw new ExclusiveBusyError(group);
        return await work();
      } finally {
        await end(session);
      }
    },
    async close() {
      await Promise.all([...open].map(end));
    },
  };
};
