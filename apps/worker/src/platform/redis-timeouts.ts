import type { QuerySql } from '@1minitman/db';
import type { JobContext } from './job';

// The Redis publish timeout of the worker's signals (P-1006, TRX-782, migration 0297):
// `vendors.redis.publish_timeout_ms`, the key the API reads through its live settings. The worker
// has no live settings: the key is read when each job run starts and held here, and every
// publisher reads the held value through `publishTimeoutMs` when it publishes. Until the first
// read, or when the key is unusable, it is the coded 1000 ms.

/** The coded publish timeout, and the key's seed. */
export const PUBLISH_TIMEOUT_MS = 1000;
const MIN = 100;
const MAX = 10000;

/** The key's value when it is a whole number within 100..10000, else the coded 1000 ms. */
export const readPublishTimeoutMs = async (sql: QuerySql): Promise<number> => {
  const [row] = await sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = 'vendors.redis.publish_timeout_ms'`;
  const value = row?.value;
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN && value <= MAX
    ? value
    : PUBLISH_TIMEOUT_MS;
};

let held = PUBLISH_TIMEOUT_MS;

/** The value last read; the publishers' default timeout getter. */
export const publishTimeoutMs = (): number => held;

/**
 * Reads the key at the start of a job run (the runner calls it before each handler). A failed
 * read keeps the value last read: a signal is best effort and never fails a job.
 */
export const refreshPublishTimeout = async (
  context: Pick<JobContext, 'database'>,
): Promise<void> => {
  try {
    held = await readPublishTimeoutMs(context.database.sql);
  } catch {
    // Kept as it was.
  }
};

/** A publisher's timeout option: a fixed value, or a getter read at each publish. */
export type PublishTimeout = number | (() => number);
export const timeoutValue = (timeout: PublishTimeout): number =>
  typeof timeout === 'function' ? timeout() : timeout;
