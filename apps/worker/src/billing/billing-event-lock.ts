import postgres from 'postgres';
import { isPooledDatabaseUrl } from '../platform/exclusive-lock';

// P-1405 (TRX-1180): `billing.sync` asks the vendors before its transaction, so an event is no
// longer locked by its row while those reads run. Two runs (a retry racing a new run, two worker
// replicas) must still not both work on one event: each event is held, for the whole of its
// processing, by a PostgreSQL session advisory lock on one dedicated connection. A session lock
// needs one backend for its life, so the connection is to the direct host (QUEUE_DATABASE_URL, as
// P-1286's exclusive lock), never through a transaction-mode pooler, where the lock and the next
// statement can land on different backends and the lock means nothing (coordinator, 1 Jan 2027).
// On a pooled URL `billing.sync` refuses to run: its events wait as `received` and the job fails.
//
// The lock keeps the runs apart; it is not what keeps an event applied once. Every attempt still
// claims the row `FOR UPDATE` with `status = 'received'` in the transaction that applies it.

/** Why a pooled URL cannot hold the event locks, as logged when the job refuses to run. */
export const POOLED_EVENT_LOCK_REASON =
  'QUEUE_DATABASE_URL goes through a connection pooler; billing.sync needs the direct database host';

/** The event locks cannot be taken on this worker's URL: the setting must change. */
export class BillingEventLockUnavailableError extends Error {
  override readonly name = 'BillingEventLockUnavailableError';
  readonly code = 'billing_event_lock_unavailable';
  constructor(readonly reason: string) {
    super(`billing.sync cannot run: ${reason}`);
  }
}

/** The advisory lock key text of one event (`hashtextextended(…, 0)` on the server). */
export const billingEventLockKey = (eventId: string) => `billing.event:${eventId}`;

export interface BillingEventLock {
  /** Takes the event's lock; false when another run holds it. */
  take(eventId: string): Promise<boolean>;
  /**
   * Whether the event's lock is still held: the driver reconnects a dropped session on its next
   * query, so the lock is alive while the backend is the one that took it.
   */
  held(eventId: string): Promise<boolean>;
  /** Releases the event's lock; a session already gone has released it on the server. */
  release(eventId: string): Promise<void>;
  /** Ends the session, which releases anything still held. */
  close(): Promise<void>;
}

/**
 * The event locks of one `billing.sync` run, on one connection to `url` (the direct host). Throws
 * BillingEventLockUnavailableError, without connecting, when `url` goes through a pooler.
 */
export const createBillingEventLock = (options: {
  url: string;
  applicationName?: string;
}): BillingEventLock => {
  if (isPooledDatabaseUrl(options.url)) {
    throw new BillingEventLockUnavailableError(POOLED_EVENT_LOCK_REASON);
  }
  const session = postgres(options.url, {
    max: 1,
    connection: { application_name: options.applicationName ?? 'worker-billing-sync' },
  });
  const holders = new Map<string, number>();
  const backend = async () => {
    const [row] = await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`.catch(() => []);
    return row?.pid ?? null;
  };
  return {
    async take(eventId) {
      const [row] = await session<{ held: boolean; pid: number }[]>`
        SELECT pg_try_advisory_lock(hashtextextended(${billingEventLockKey(eventId)}, 0)) AS held,
               pg_backend_pid() AS pid`;
      if (!row?.held) return false;
      holders.set(eventId, row.pid);
      return true;
    },
    async held(eventId) {
      const holder = holders.get(eventId);
      return holder !== undefined && (await backend()) === holder;
    },
    async release(eventId) {
      const holder = holders.get(eventId);
      holders.delete(eventId);
      if (holder === undefined || (await backend()) !== holder) return;
      await session`
        SELECT pg_advisory_unlock(hashtextextended(${billingEventLockKey(eventId)}, 0))`.catch(
        () => undefined,
      );
    },
    async close() {
      holders.clear();
      try {
        await session.end({ timeout: 5 });
      } catch {
        // Already gone: nothing to release.
      }
    },
  };
};
