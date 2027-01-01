import {
  WORKER_HEARTBEAT_KEY,
  WORKER_HEARTBEAT_STALE_SECONDS,
  type SiteDeployerState,
  type WorkerHeartbeat,
} from '@1minitman/contracts';
import { timeoutValue, type PublishTimeout } from './redis-timeouts';

// The worker's liveness (P-1087, TRX-863, finding #3 of P-1082): every
// `WORKER_HEARTBEAT_INTERVAL_MS` the worker sets `worker:heartbeat` in the API's Redis to
// `{ at, version }`, expiring after `WORKER_HEARTBEAT_STALE_SECONDS`. The API shows it in `/ready`
// for information and answers `GET /health/worker` from it, which the uptime monitor polls.
// P-1426 (TRX-1201): each beat also says whether `site.publish` has the real website deployer
// (`site_deployer`), so A29's runs list tells what the worker has; a check that fails or runs
// past the timeout leaves the field out (read as not configured), and the beat is written anyway.

/** The part of Bun's `RedisClient` the heartbeat uses. */
export interface HeartbeatRedis {
  send(command: string, args: string[]): Promise<unknown>;
}

/** The value of `promise` if it settles within `ms`; undefined if it fails or takes longer. */
const within = async <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
};

/** Writes one heartbeat; rejects when Redis does not answer within the timeout. */
export const beat = async (
  redis: HeartbeatRedis,
  {
    version,
    timeoutMs,
    now = Date.now,
    siteDeployer,
  }: {
    version: string;
    timeoutMs: PublishTimeout;
    now?: () => number;
    /** P-1426: what the site deployer is now; absent, the beat says nothing of it. */
    siteDeployer?: () => Promise<SiteDeployerState>;
  },
): Promise<WorkerHeartbeat> => {
  const ms = timeoutValue(timeoutMs);
  const deployer = siteDeployer ? await within(siteDeployer(), ms) : undefined;
  const value: WorkerHeartbeat = {
    at: new Date(now()).toISOString(),
    version: version.slice(0, 64),
    ...(deployer ? { site_deployer: deployer } : {}),
  };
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
