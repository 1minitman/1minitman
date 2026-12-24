import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { ProblemError } from '../errors';
import type { AppEnv } from '../http/context';
import { requestContext } from '../http/middleware';
import { errorHandler } from '../http/problem';
import { createLogger } from '../logger';
import {
  CLIENT_COUNTRY_HEADER,
  CLIENT_PLATFORM_HEADER,
  CLIENT_VERSION_HEADER,
  observe,
  UNMATCHED_ROUTE,
} from './observe';
import type { RequestMetrics, RequestObservation } from './request-metrics';
import { noopTelemetry, type ErrorTags, type Telemetry } from './telemetry';
import { buildTestApp } from './test-support';

const recorder = () => {
  const seen: RequestObservation[] = [];
  const metrics: RequestMetrics = {
    record: (o) => seen.push(o),
    drain: () => ({ rollups: [], ipRollups: [], samples: [] }),
  };
  return { metrics, seen };
};

const fakeTelemetry = () => {
  const routes: string[] = [];
  const statuses: number[] = [];
  const errors: Array<{ error: unknown; tags: ErrorTags }> = [];
  const traceHeaders: Array<Record<string, string | undefined>> = [];
  const telemetry: Telemetry = {
    ...noopTelemetry,
    enabled: true,
    traceRequest: (request, handler) => {
      traceHeaders.push({ ...request.headers });
      return handler({
        setRoute: (method, key) => routes.push(`${method} ${key}`),
        setStatus: (status) => statuses.push(status),
      });
    },
    captureException: (error, tags) => errors.push({ error, tags }),
  };
  return { telemetry, routes, statuses, errors, traceHeaders };
};

/** A small app with the platform's request id, observer and error handler, and test routes. */
const routedApp = (metrics: RequestMetrics, telemetry: Telemetry) => {
  const app = new Hono<AppEnv>();
  app.use('*', requestContext(createLogger('error')));
  app.use('*', observe({ metrics, telemetry, now: () => 1_000 }));
  app.onError(errorHandler);
  const v1 = new Hono<AppEnv>();
  v1.get('/things/:id', (c) => c.json({ id: c.req.param('id') }));
  v1.post('/things', (c) => c.body(null, 201));
  v1.get('/limited', () => {
    throw new ProblemError('rate_limited', { retry_after_seconds: 5 });
  });
  v1.get('/broken', () => {
    throw new Error('boom');
  });
  v1.get('/ws', (c) => c.text('upgrade'));
  app.route('/v1', v1);
  return app;
};

describe('observe middleware', () => {
  test('records the route pattern, never the concrete path or its query', async () => {
    const { metrics, seen } = recorder();
    const { telemetry, routes, statuses } = fakeTelemetry();
    const res = await routedApp(metrics, telemetry).request('/v1/things/abc-123?email=x', {
      headers: {
        [CLIENT_PLATFORM_HEADER]: 'iOS',
        [CLIENT_VERSION_HEADER]: '1.4.0',
        [CLIENT_COUNTRY_HEADER]: 'ng',
        'x-forwarded-for': '192.0.2.44',
      },
    });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      at: 1_000,
      routeKey: '/v1/things/:id',
      method: 'GET',
      status: 200,
      platform: 'ios',
      appVersion: '1.4.0',
      country: 'NG',
      errorCode: null,
    });
    expect(seen[0]?.requestId).toBe(res.headers.get('x-request-id') ?? '');
    expect(JSON.stringify(seen[0])).not.toContain('abc-123');
    expect(routes).toEqual(['GET /v1/things/:id']);
    expect(statuses).toEqual([200]);
  });

  // MOD-17 rule 10 (P-0944, the gate map): what feeds the IP rollups and the samples holds the
  // /24 or /48 prefix and the route pattern only, never the query string or the full address.
  test('rule 10: the IP rollup and the sample get the prefix and the route pattern, never the query string or the full address', async () => {
    const { metrics, seen } = recorder();
    // The client address as the platform's client-ip middleware sets it, ahead of the observer.
    const app = new Hono<AppEnv>();
    app.use('*', requestContext(createLogger('error')));
    app.use('*', async (c, next) => {
      c.set('clientIp', '192.0.2.44');
      await next();
    });
    app.use('*', observe({ metrics, telemetry: noopTelemetry, now: () => 1_000 }));
    app.get('/v1/things/:id', (c) => c.json({ id: c.req.param('id') }));
    const res = await app.request('/v1/things/abc-123?email=someone%40example.test&token=s3cret');
    expect(res.status).toBe(200);
    expect([seen[0]?.routeKey, seen[0]?.ipPrefix]).toEqual(['/v1/things/:id', '192.0.2.0/24']);
    const recorded = JSON.stringify(seen[0]);
    for (const leak of ['?', 'email', 'example.test', 's3cret', '192.0.2.44', 'abc-123']) {
      expect(recorded).not.toContain(leak);
    }
  });

  test('unknown platform, version and country headers fall back to the column defaults', async () => {
    const { metrics, seen } = recorder();
    await routedApp(metrics, noopTelemetry).request('/v1/things', {
      method: 'POST',
      headers: {
        [CLIENT_PLATFORM_HEADER]: 'windows phone',
        [CLIENT_VERSION_HEADER]: 'latest; DROP TABLE',
        [CLIENT_COUNTRY_HEADER]: 'XX',
        'content-length': '0',
      },
    });
    expect(seen[0]).toMatchObject({
      routeKey: '/v1/things',
      method: 'POST',
      status: 201,
      platform: 'unknown',
      appVersion: null,
      country: 'ZZ',
    });
  });

  test('a path that matches no route is counted once as unmatched', async () => {
    const { metrics, seen } = recorder();
    const res = await routedApp(metrics, noopTelemetry).request('/v1/no/such/9f2c');
    expect(res.status).toBe(404);
    expect(seen[0]?.routeKey).toBe(UNMATCHED_ROUTE);
  });

  test('a problem keeps its registry code; an unexpected error is reported with ids only', async () => {
    const { metrics, seen } = recorder();
    const { telemetry, errors } = fakeTelemetry();
    const app = routedApp(metrics, telemetry);
    expect((await app.request('/v1/limited')).status).toBe(429);
    const broken = await app.request('/v1/broken');
    expect(broken.status).toBe(500);
    expect(seen.map((o) => [o.status, o.errorCode])).toEqual([
      [429, 'rate_limited'],
      [500, 'internal'],
    ]);
    // ProblemErrors are answers, not crashes: only the unexpected error reaches Sentry.
    expect(errors).toHaveLength(1);
    expect((errors[0]?.error as Error).message).toBe('boom');
    expect(errors[0]?.tags).toEqual({
      request_id: broken.headers.get('x-request-id') ?? '',
      route: '/v1/broken',
    });
  });

  test('the WebSocket path counts as WS; preflight and HEAD are not counted', async () => {
    const { metrics, seen } = recorder();
    const app = routedApp(metrics, noopTelemetry);
    await app.request('/v1/ws');
    await app.request('/v1/things/1', { method: 'OPTIONS' });
    await app.request('/v1/things/1', { method: 'HEAD' });
    expect(seen.map((o) => o.method)).toEqual(['WS']);
  });

  test('passes the caller trace headers to the tracer', async () => {
    const { telemetry, traceHeaders } = fakeTelemetry();
    const sentryTrace = '0123456789abcdef0123456789abcdef-0123456789abcdef-1';
    await routedApp(recorder().metrics, telemetry).request('/v1/things/1', {
      headers: { 'sentry-trace': sentryTrace, baggage: 'sentry-sample_rate=1' },
    });
    expect(traceHeaders).toEqual([{ sentryTrace, baggage: 'sentry-sample_rate=1' }]);
  });

  test('a metrics failure never fails the request', async () => {
    const metrics: RequestMetrics = {
      record: () => {
        throw new Error('metrics broken');
      },
      drain: () => ({ rollups: [], ipRollups: [], samples: [] }),
    };
    const res = await routedApp(metrics, noopTelemetry).request('/v1/things/1');
    expect(res.status).toBe(200);
  });

  test('the full app counts refusals by the platform middleware too', async () => {
    const { metrics, seen } = recorder();
    const app = buildTestApp({ metrics, telemetry: noopTelemetry });
    expect((await app.request('/health')).status).toBe(200);
    expect((await app.request('/ready')).status).toBe(200);
    expect(seen.map((o) => [o.routeKey, o.status])).toEqual([
      ['/health', 200],
      ['/ready', 200],
    ]);
    // Without observability the app still serves (tests that do not pass it).
    expect((await buildTestApp(undefined).request('/health')).status).toBe(200);
  });
});
