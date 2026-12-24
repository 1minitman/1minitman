import {
  adminAnalyticsDefinitionsRoute,
  adminAnalyticsFunnelRoute,
  adminAnalyticsMarketsRoute,
  adminAnalyticsMatchingRoute,
  adminAnalyticsRetentionRoute,
  adminAnalyticsSafetyRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import type { Scope } from '../../admin-access';
import type { AdminAnalytics } from '../application/ports';
import { metricDefinitions } from '../domain/definitions';

// `/admin/v1/analytics` A34 tabs (MOD-18-API-04b, P-0607; TRX-392). `analytics.read`, run as a
// scoped permission: the pipeline admits any grant of it, and the reads count only the members
// the grants cover (P-0606: country, city; a queue or own grant covers none, so empty aggregates).
// No audit row (a read), no analytics event (plan §4.1).

export const ANALYTICS_READ = 'analytics.read';

export interface AdminAnalyticsRoutesDeps {
  guards: AdminGuards;
  /** The admin's scopes for a permission (`adminScopes`). */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  analytics?: AdminAnalytics;
}

export const mountAdminAnalyticsRoutes = (
  router: Router,
  deps: AdminAnalyticsRoutesDeps,
): Router => {
  router.on(
    'GET',
    [
      '/analytics/funnel',
      '/analytics/retention',
      '/analytics/matching',
      '/analytics/safety',
      '/analytics/markets',
      '/analytics/definitions',
    ],
    deps.guards.requireAdmin(ANALYTICS_READ, { scoped: true }),
  );
  const service = (): AdminAnalytics => {
    if (!deps.analytics) throw new ProblemError('dependency_unavailable');
    return deps.analytics;
  };
  const scopes = (c: Context<AppEnv>) => deps.scopesOf(currentAdmin(c).adminId, ANALYTICS_READ);

  router.openapi(adminAnalyticsFunnelRoute, async (c) =>
    c.json((await service().funnel(await scopes(c), c.req.valid('query'))) as never, 200),
  );
  router.openapi(adminAnalyticsRetentionRoute, async (c) =>
    c.json((await service().retention(await scopes(c), c.req.valid('query'))) as never, 200),
  );
  router.openapi(adminAnalyticsMatchingRoute, async (c) =>
    c.json((await service().matching(await scopes(c), c.req.valid('query'))) as never, 200),
  );
  router.openapi(adminAnalyticsSafetyRoute, async (c) =>
    c.json((await service().safety(await scopes(c), c.req.valid('query'))) as never, 200),
  );
  router.openapi(adminAnalyticsMarketsRoute, async (c) =>
    c.json((await service().markets(await scopes(c), c.req.valid('query'))) as never, 200),
  );
  // P-0957: the metric registry; no member data, so any grant of the permission reads it all.
  router.openapi(adminAnalyticsDefinitionsRoute, (c) => c.json(metricDefinitions(), 200));
  return router;
};
