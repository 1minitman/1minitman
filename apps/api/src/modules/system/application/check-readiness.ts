import type { DependencyProbe, DependencyStatus } from '../domain/dependency-probe';

export interface ReadinessReport {
  status: 'ready' | 'degraded';
  checks: {
    database: DependencyStatus;
    redis: DependencyStatus;
    migrations: DependencyStatus;
    /** For information only (P-1087): never changes the status. */
    worker?: DependencyStatus;
  };
}

const TIMEOUT_MS = 2_000;

const check = async (probe: DependencyProbe): Promise<DependencyStatus> => {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      probe.ping(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
      }),
    ]);
    const latency = Math.round(performance.now() - started);
    const slowAfter = probe.slowAfterMs?.();
    return slowAfter !== undefined && latency > slowAfter
      ? { status: 'up', latency_ms: latency, detail: `slower than ${slowAfter} ms` }
      : { status: 'up', latency_ms: latency };
  } catch (error) {
    return { status: 'down', detail: error instanceof Error ? error.message : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Use case: ask every dependency in parallel and summarise. The database, Redis and the
 * migrations decide the status (TRX-012); the worker's heartbeat, when a probe is given, is shown
 * for information only (P-1087, TRX-863), so neither the API nor the deploy smoke depends on it.
 */
export const createCheckReadiness =
  (probes: {
    database: DependencyProbe;
    redis: DependencyProbe;
    migrations: DependencyProbe;
    worker?: DependencyProbe;
  }) =>
  async (): Promise<ReadinessReport> => {
    const [database, redis, migrations, worker] = await Promise.all([
      check(probes.database),
      check(probes.redis),
      check(probes.migrations),
      probes.worker ? check(probes.worker) : undefined,
    ]);
    const ready = database.status === 'up' && redis.status === 'up' && migrations.status === 'up';
    return {
      status: ready ? 'ready' : 'degraded',
      checks: { database, redis, migrations, ...(worker ? { worker } : {}) },
    };
  };

export type CheckReadiness = ReturnType<typeof createCheckReadiness>;
