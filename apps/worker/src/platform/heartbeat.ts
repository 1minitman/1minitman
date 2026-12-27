import {
  WORKER_HEARTBEAT_KEY,
  WORKER_HEARTBEAT_STALE_SECONDS,
  type WorkerHeartbeat,
} from '@1minitman/contracts';
import { timeoutValue, type PublishTimeout } from './redis-timeouts';

// The worker's liveness (P-1087, TRX-863, finding #3 of P-1082): every
// `WORKER_HEARTBEAT_INTERVAL_MS` the worker sets `worker:heartbeat` in the API's Redis to
// `{ at, version }`, expiring after `WORKER_HEARTBEAT_STALE_SECONDS`. The API shows it in `/ready`
// for information and answers `GET /health/worker` from it, which the uptime monitor polls.

/** The part of Bun's `RedisClient` the heartbeat uses. */
export interface HeartbeatRedis {
  send(command: string, args: string[]): Promise<unknown>;
}

/** Writes one heartbeat; rejects when Redis does not answer within the timeout. */
export const beat = async (
  redis: HeartbeatRedis,
  {
    version,
    timeoutMs,
    now = Date.now,
  }: { version: string; timeoutMs: PublishTimeout; now?: () => number },
): Promise<WorkerHeartbeat> => {
  const value: WorkerHeartbeat = {
    at: new Date(now()).toISOString(),
    version: version.slice(0, 64),
  };
  const ms = timeoutValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      redis.send('SET', [
        WORKER_HEARTBEAT_KEY,
        JSON.stringify(value),
        'EX',
        String(WORKER_HEARTBEAT_STALE_SECONDS),
      ]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`heartbeat timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  return value;
};
