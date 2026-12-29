import { availableParallelism } from 'node:os';
import { ProblemError } from '../errors';

/**
 * P-1151 (TRX-925): how many Argon2id hashes and checks run at once in one API process.
 *
 * Bun's `Bun.password` already runs off the event loop, on its own threads. But each hash holds
 * 64 MiB, and past about one per CPU the hashes fight over memory bandwidth: on an 8-CPU machine,
 * 8 at once checked about 14 passwords a second and 50 at once about 7 (P-1147). With no bound, a
 * burst of sign-ins made every one of them wait for all the others (p95 8.7 s at 50 sign-ins).
 *
 * So the work takes a permit. Waiters queue in arrival order; a full queue, or a wait past
 * `maxWaitMs`, is refused at once with 503 `dependency_unavailable` and `Retry-After`, so the
 * caller retries instead of holding a request open. A refusal is never a wrong password: it is
 * thrown before the caller records an attempt or counts toward lockout.
 *
 * The admin lane keeps one permit of its own (when there are at least two), so a flood of member
 * sign-ins never locks the console out; admin waiters are also let in first.
 */
export type HashLane = 'member' | 'admin';

/** The default permits: the CPUs, at most 4 (a container can report the host's CPUs). */
export const DEFAULT_HASH_PERMITS_CAP = 4;
/** Waiters allowed per lane, as a multiple of the permits. */
export const HASH_QUEUE_FACTOR = 4;
/** The longest a hash waits for a permit before it is refused. */
export const HASH_MAX_WAIT_MS = 2_000;
/** The `Retry-After` of the refusal. */
export const HASH_RETRY_AFTER_SECONDS = 2;

export const defaultHashPermits = (cpus: number = availableParallelism()): number =>
  Math.max(1, Math.min(cpus, DEFAULT_HASH_PERMITS_CAP));

export interface HashLimiterOptions {
  permits: number;
  queueFactor?: number;
  maxWaitMs?: number;
}

export interface HashLimiter {
  run<T>(lane: HashLane, work: () => Promise<T>): Promise<T>;
  /**
   * P-1171 (TRX-945): true when `run(lane, …)` would be refused at once (no permit free and the
   * lane's queue full). A route asks it before any other work, so a refusal costs nothing.
   */
  full(lane: HashLane): boolean;
  /** For tests and logs: permits in use and waiters per lane. */
  state(): { active: number; waiting: Record<HashLane, number> };
}

interface Waiter {
  start: () => void;
  timer: ReturnType<typeof setTimeout>;
}

/** The refusal of a busy limiter, also answered by a route that asks `full()` first (P-1171). */
export const hashBusyProblem = () =>
  new ProblemError(
    'dependency_unavailable',
    {
      detail: 'Too many passwords are being checked right now. Try again shortly.',
      retry_after_seconds: HASH_RETRY_AFTER_SECONDS,
    },
    // A load state, not a fault (P-1088): logged with the request, not sent to Sentry.
    { expected: true },
  );

export const createHashLimiter = ({
  permits,
  queueFactor = HASH_QUEUE_FACTOR,
  maxWaitMs = HASH_MAX_WAIT_MS,
}: HashLimiterOptions): HashLimiter => {
  if (!Number.isInteger(permits) || permits < 1) {
    throw new Error(`password hash permits must be a positive integer, got ${permits}`);
  }
  // With one permit there is nothing to set aside: both lanes share it.
  const memberCap = permits >= 2 ? permits - 1 : permits;
  const queueLimit = permits * queueFactor;
  let active = 0;
  const queues: Record<HashLane, Waiter[]> = { member: [], admin: [] };

  const canStart = (lane: HashLane) => active < (lane === 'admin' ? permits : memberCap);

  const pump = () => {
    for (const lane of ['admin', 'member'] as const) {
      const queue = queues[lane];
      while (queue.length > 0 && canStart(lane)) {
        const waiter = queue.shift()!;
        clearTimeout(waiter.timer);
        active += 1;
        waiter.start();
      }
    }
  };

  const startsNow = (lane: HashLane) => queues[lane].length === 0 && canStart(lane);
  const full = (lane: HashLane) => !startsNow(lane) && queues[lane].length >= queueLimit;

  const acquire = (lane: HashLane): Promise<void> => {
    if (startsNow(lane)) {
      active += 1;
      return Promise.resolve();
    }
    if (full(lane)) return Promise.reject(hashBusyProblem());
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        start: resolve,
        timer: setTimeout(() => {
          const queue = queues[lane];
          const at = queue.indexOf(waiter);
          if (at >= 0) queue.splice(at, 1);
          reject(hashBusyProblem());
        }, maxWaitMs),
      };
      queues[lane].push(waiter);
    });
  };

  return {
    async run(lane, work) {
      await acquire(lane);
      try {
        return await work();
      } finally {
        active -= 1;
        pump();
      }
    },
    full,
    state: () => ({
      active,
      waiting: { member: queues.member.length, admin: queues.admin.length },
    }),
  };
};
