import {
  MEMBER_WS_PATH,
  SURFACES,
  SURFACE_NAMES,
  WEB_SESSION_HEADERS,
  type SurfaceName,
} from '@1minitman/contracts';
import { Scalar } from '@scalar/hono-api-reference';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { Env } from './config/env';
import { createSystemRouter, type CheckReadiness, type CheckWorker } from './modules/system';
import { bodyLimits, type BodyLimitName, type BodyLimitValue } from './platform/body-limit';
import { defaultNoStore, edgeCity, requestContext } from './platform/http/middleware';
import { errorHandler, notFoundHandler } from './platform/http/problem';
import { createRouter } from './platform/http/router';
import type { Logger } from './platform/logger';
import {
  noopRequestMetrics,
  noopTelemetry,
  observe,
  TRACE_HEADERS,
  type ObserveOptions,
} from './platform/observability';
import { adminEdgeGate } from './platform/auth/admin-edge';
import { ipRuleGuard, type IpRuleCheck } from './platform/ip-rules';
import { originLock } from './platform/origin';
import { createSurfaceRouter, createWebhooksRouter, type SurfaceDeps } from './surfaces';

/** The client identity headers every browser client sends (`packages/contracts` `clientHeaders`). */
export const CLIENT_HEADERS = ['X-Client-Platform', 'X-Client-Version'] as const;

export interface AppDeps {
  env: Pick<Env, 'APP_ENV' | 'APP_VERSION' | 'CORS_ALLOWED_ORIGINS' | 'ORIGIN_SHARED_SECRET'> &
    Partial<Pick<Env, 'ADMIN_EDGE_SECRET' | 'TRUST_EDGE_CITY_HEADER'>>;
  logger: Logger;
  checkReadiness: CheckReadiness;
  /**
   * P-1087 (TRX-863): the worker's heartbeat behind `GET /health/worker`. Left out (tests of
   * other modules), that route answers 503 `not checked`.
   */
  checkWorker?: CheckWorker;
  surfaces: SurfaceDeps;
  /**
   * Request rollups, tracing and error reporting (MOD-00-API-09). The composition root passes
   * the flushed metrics and Sentry; left out (tests), nothing is measured or traced.
   */
  observability?: ObserveOptions;
  /**
   * MOD-17-API-02 (P-0771): the IP deny check, right after the origin lock. Left out (tests of
   * other modules), no IP rule is checked.
   */
  ipRules?: IpRuleCheck;
  /**
   * P-1003: the body-size limit per surface, read from the live settings on each request; left
   * out (tests), the coded limits.
   */
  bodyLimits?: Readonly<Record<BodyLimitName, BodyLimitValue>>;
}

const SERVICE = '1minitman-api';

/** OpenAPI document for one surface: its own routes plus the shared system routes. */
export const buildOpenApiDocument = (deps: AppDeps, surface: SurfaceName) =>
  createRouter()
    .route('/', systemRouter(deps))
    .route('/', createSurfaceRouter(surface, deps.surfaces))
    .getOpenAPI31Document({
      openapi: '3.1.0',
      info: { title: SURFACES[surface].title, version: deps.env.APP_VERSION },
    });

const systemRouter = (deps: AppDeps) =>
  createSystemRouter({
    service: SERVICE,
    version: deps.env.APP_VERSION,
    environment: deps.env.APP_ENV,
    checkReadiness: deps.checkReadiness,
    ...(deps.checkWorker ? { checkWorker: deps.checkWorker } : {}),
  });

/** Composition root for HTTP: pure function of its dependencies, so tests can build an app in memory. */
export const createApp = (deps: AppDeps) => {
  const app = createRouter();
  const surfaceDeps = deps.surfaces;

  // P-1116 (TRX-890): first, so every response leaves with `Cache-Control: no-store` unless an
  // allow-listed route chose a cacheable value (`cacheFor`, platform/http/cache.ts).
  app.use('*', defaultNoStore());
  app.use('*', requestContext(deps.logger));
  // The request span, error report and rollup entry; before the origin lock, so refusals count.
  app.use(
    '*',
    observe(deps.observability ?? { metrics: noopRequestMetrics, telemetry: noopTelemetry }),
  );
  // Rule 9: outside local only Cloudflare traffic is served, and the client IP comes from
  // CF-Connecting-IP alone (MOD-00-API-05). Right after the request id, so a refusal is logged.
  app.use('*', originLock({ appEnv: deps.env.APP_ENV, secret: deps.env.ORIGIN_SHARED_SECRET }));
  // MOD-17-API-02 (P-0771): a live deny rule for the surface refuses, before any rate limiter.
  if (deps.ipRules) app.use('*', ipRuleGuard(deps.ipRules));
  // TRX-182: the visitor city only where the deployment trusts the edge to have written it.
  app.use('*', edgeCity({ trusted: deps.env.TRUST_EDGE_CITY_HEADER === true }));
  app.use('*', secureHeaders());
  app.use(
    '*',
    cors({
      origin: deps.env.CORS_ALLOWED_ORIGINS,
      credentials: true,
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
        'If-Match',
        // The catalogue reads' conditional GET (MOD-02-API-08, TRX-129).
        'If-None-Match',
        'X-Request-Id',
        // The client's identity (GAP-MOD00-39 (b)); the browser clients send both on every call.
        ...CLIENT_HEADERS,
        // The web app's cookie session: the mode switch and the CSRF header (MOD-03-API-09).
        ...Object.keys(WEB_SESSION_HEADERS),
        // The caller's trace (TRX-097), so a console or web span joins the API's.
        ...TRACE_HEADERS,
      ],
      exposeHeaders: ['X-Request-Id', 'ETag'],
      maxAge: 600,
    }),
  );
  // Body-size limits per surface [TR §13.1]; a body over its limit is never read whole.
  app.use('*', bodyLimits(deps.bodyLimits));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);

  app.route('/', systemRouter(deps));
  // The member WebSocket (MOD-00-API-07). Not an OpenAPI operation: the upgrade carries no
  // credential (the token is the first frame, TRX-034) and the frames are described by the
  // realtime envelopes in packages/contracts.
  const { gateway } = surfaceDeps.realtime;
  app.get(MEMBER_WS_PATH, (c) => gateway.upgrade(c));
  // TRX-009: /admin/v1 is served only when forwarded from the console's origin (MOD-01-API-01).
  const adminGate = adminEdgeGate({
    appEnv: deps.env.APP_ENV,
    secret: deps.env.ADMIN_EDGE_SECRET ?? '',
  });
  app.use(SURFACES.admin.basePath, adminGate);
  app.use(`${SURFACES.admin.basePath}/*`, adminGate);
  for (const name of SURFACE_NAMES) app.route('/', createSurfaceRouter(name, surfaceDeps));
  app.route('/', createWebhooksRouter(surfaceDeps));

  // API reference: never served in production.
  if (deps.env.APP_ENV !== 'production') {
    for (const name of SURFACE_NAMES) {
      app.get(`/openapi/${name}.json`, (c) => c.json(buildOpenApiDocument(deps, name)));
    }
    app.get(
      '/docs',
      Scalar({
        sources: SURFACE_NAMES.map((name) => ({
          title: SURFACES[name].title,
          url: `/openapi/${name}.json`,
        })),
      }),
    );
  }
  return app;
};
