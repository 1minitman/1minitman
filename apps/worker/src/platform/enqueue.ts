import type { PgBoss } from 'pg-boss';

// P-1025 (TRX-801): a poller's "queue this row once". pg-boss 12 enforces a `singletonKey` sent
// with `send()` only on short, singleton, stately, exclusive or key_strict_fifo queues (or with
// `singletonSeconds`), and our queues are `standard`; a queue's policy cannot be changed after it
// is created. `upsert()` by `singletonKey` works on any policy: its unique index (`job_i13`, a
// waiting job per name and key) makes a second upsert of the same key edit the waiting job rather
// than add one. So a row has at most one waiting job, and at most one more while one is active,
// which the handler's own guard ends without work.

/** The part of pg-boss a poller needs. */
export type KeyedQueue = Pick<PgBoss, 'upsert'>;

/** Queues `data` under `key` unless a job for that key is already waiting; true when queued now. */
export const enqueueOnce = async (
  queue: KeyedQueue,
  name: string,
  data: object,
  key: string,
): Promise<boolean> => (await queue.upsert(name, data, { singletonKey: key })).inserted > 0;
