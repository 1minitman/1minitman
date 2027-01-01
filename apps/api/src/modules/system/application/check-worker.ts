import {
  WORKER_HEARTBEAT_STALE_SECONDS,
  WorkerHeartbeatSchema,
  type WorkerHealth,
} from '@1minitman/contracts';
import type { DependencyProbe } from '../domain/dependency-probe';

/**
 * Use case (P-1087, TRX-863): the worker's liveness from its Redis heartbeat. `up` when the
 * newest heartbeat is at most `WORKER_HEARTBEAT_STALE_SECONDS` old; `down` when it is missing,
 * unreadable or older, or Redis cannot be read. `read` returns the key's raw value, or null.
 */
export const createCheckWorker =
  (read: () => Promise<string | null>, now: () => number = Date.now) =>
  async (): Promise<WorkerHealth> => {
    let raw: string | null;
    try {
      raw = await read();
    } catch {
      // A fixed label: the route is public, so no store error text leaves it (review of #1054).
      return { status: 'down', detail: 'heartbeat not read' };
    }
    if (raw === null) return { status: 'down', detail: 'no heartbeat' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const beat = WorkerHeartbeatSchema.safeParse(parsed);
    if (!beat.success) return { status: 'down', detail: 'heartbeat unreadable' };
    const ageSeconds = Math.max(0, Math.floor((now() - Date.parse(beat.data.at)) / 1000));
    const fresh = ageSeconds <= WORKER_HEARTBEAT_STALE_SECONDS;
    return {
      status: fresh ? 'up' : 'down',
      at: beat.data.at,
      age_seconds: ageSeconds,
      version: beat.data.version,
      ...(fresh ? {} : { detail: `heartbeat older than ${WORKER_HEARTBEAT_STALE_SECONDS} s` }),
    };
  };

export type CheckWorker = ReturnType<typeof createCheckWorker>;

/**
 * P-1426 (TRX-1201): whether the worker's `site.publish` has the real website deployer, as its
 * newest heartbeat says (`site_deployer`). Only a fresh heartbeat that says `configured` counts: a
 * stale, missing or unreadable one, or one from a worker that does not say, is not configured. A29's
 * runs list shows it. Never throws: Redis failing reads as not configured.
 */
export const createSiteDeployerCheck =
  (read: () => Promise<string | null>, now: () => number = Date.now) =>
  async (): Promise<boolean> => {
    let raw: string | null;
    try {
      raw = await read();
    } catch {
      return false;
    }
    if (raw === null) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    const beat = WorkerHeartbeatSchema.safeParse(parsed);
    if (!beat.success) return false;
    const ageSeconds = Math.max(0, Math.floor((now() - Date.parse(beat.data.at)) / 1000));
    return ageSeconds <= WORKER_HEARTBEAT_STALE_SECONDS && beat.data.site_deployer === 'configured';
  };

/** The heartbeat as a readiness probe: shown in `/ready` for information only. */
export const workerProbe = (checkWorker: CheckWorker): DependencyProbe => ({
  name: 'worker',
  ping: async () => {
    const health = await checkWorker();
    if (health.status === 'down') throw new Error(health.detail ?? 'down');
  },
});
