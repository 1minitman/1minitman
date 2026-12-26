import type { Environment } from '@1minitman/contracts';
import { healthRoute, readinessRoute, workerHealthRoute } from '@1minitman/contracts/routes';
import { createRouter } from '../../../platform/http/router';
import type { CheckReadiness } from '../application/check-readiness';
import type { CheckWorker } from '../application/check-worker';

export interface SystemRouterDeps {
  service: string;
  version: string;
  environment: Environment;
  checkReadiness: CheckReadiness;
  /** P-1087: the worker's heartbeat; left out (tests of other modules), the worker reads down. */
  checkWorker?: CheckWorker;
}

export const createSystemRouter = (deps: SystemRouterDeps) =>
  createRouter()
    .openapi(healthRoute, (c) =>
      c.json(
        {
          status: 'ok' as const,
          service: deps.service,
          version: deps.version,
          environment: deps.environment,
          time: new Date().toISOString(),
        },
        200,
      ),
    )
    .openapi(readinessRoute, async (c) => {
      const report = await deps.checkReadiness();
      return c.json(report, report.status === 'ready' ? 200 : 503);
    })
    // P-1087 (TRX-863): the uptime monitor's probe of the worker (MOD-00-OPS-06).
    .openapi(workerHealthRoute, async (c) => {
      const health = deps.checkWorker
        ? await deps.checkWorker()
        : { status: 'down' as const, detail: 'not checked' };
      return c.json(health, health.status === 'up' ? 200 : 503);
    });
