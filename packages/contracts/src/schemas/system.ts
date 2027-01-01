import { z } from 'zod';

export const EnvironmentSchema = z.enum(['local', 'dev', 'demo', 'staging', 'production']);
export type Environment = z.infer<typeof EnvironmentSchema>;

/** Liveness: the process is up. Never touches a dependency. */
export const HealthSchema = z
  .object({
    status: z.literal('ok'),
    service: z.string(),
    version: z.string(),
    environment: EnvironmentSchema,
    time: z.string(),
  })
  .meta({ id: 'Health' });
export type Health = z.infer<typeof HealthSchema>;

export const DependencyCheckSchema = z.object({
  status: z.enum(['up', 'down']),
  latency_ms: z.number().optional(),
  detail: z.string().optional(),
});

/**
 * Readiness: the dependencies this instance needs to serve traffic. `migrations` is `down` while
 * the newest migration the code knows is not applied (P-1087, TRX-863; a database ahead of the
 * code passes). `worker` is the worker's heartbeat, for information only: it never changes the
 * status or the code, so the API and the deploy smoke never depend on the worker.
 */
export const ReadinessSchema = z
  .object({
    status: z.enum(['ready', 'degraded']),
    checks: z.object({
      database: DependencyCheckSchema,
      redis: DependencyCheckSchema,
      migrations: DependencyCheckSchema,
      worker: DependencyCheckSchema.optional(),
    }),
  })
  .meta({ id: 'Readiness' });
export type Readiness = z.infer<typeof ReadinessSchema>;

/** P-1426: what the worker's site deployer is, as its heartbeat says. */
export const SITE_DEPLOYER_STATES = ['configured', 'placeholder'] as const;
export type SiteDeployerState = (typeof SITE_DEPLOYER_STATES)[number];

/**
 * The worker's heartbeat (P-1087, TRX-863): every `WORKER_HEARTBEAT_INTERVAL_MS` the worker sets
 * `WORKER_HEARTBEAT_KEY` in the API's Redis to this value, expiring after
 * `WORKER_HEARTBEAT_STALE_SECONDS`; older than that, or missing, the worker is down.
 */
export const WorkerHeartbeatSchema = z.object({
  /** When the worker wrote it (ISO 8601). */
  at: z.iso.datetime(),
  /** The worker's `APP_VERSION`. */
  version: z.string().max(64),
  /**
   * P-1426 (TRX-1201): whether the worker's `site.publish` has the real website deployer
   * (`configured`: every setting and the Cloudflare zone id are in) or the placeholder. Absent when
   * the worker could not tell this beat (or is older than this field): read as not configured.
   * A29's publish runs list shows it; never a setting's value.
   */
  site_deployer: z.enum(SITE_DEPLOYER_STATES).optional(),
});
export type WorkerHeartbeat = z.infer<typeof WorkerHeartbeatSchema>;
export const WORKER_HEARTBEAT_KEY = 'worker:heartbeat';
export const WORKER_HEARTBEAT_INTERVAL_MS = 30_000;
export const WORKER_HEARTBEAT_STALE_SECONDS = 90;

/** `GET /health/worker`: the worker's heartbeat, for the uptime monitor (MOD-00-OPS-06). */
export const WorkerHealthSchema = z
  .object({
    status: z.enum(['up', 'down']),
    /** When the newest heartbeat was written; absent when there is none. */
    at: z.string().optional(),
    /** Its age in whole seconds. */
    age_seconds: z.number().int().optional(),
    /** The worker's version from that heartbeat. */
    version: z.string().optional(),
    detail: z.string().optional(),
  })
  .meta({ id: 'WorkerHealth' });
export type WorkerHealth = z.infer<typeof WorkerHealthSchema>;
