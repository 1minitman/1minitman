import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { ProblemError } from '../errors';
import type { AppEnv } from '../http/context';
import { requestContext } from '../http/middleware';
import { errorHandler, problemResponse } from '../http/problem';
import { createLogger } from '../logger';
import {
  CLIENT_COUNTRY_HEADER,
  CLIENT_PLATFORM_HEADER,
  CLIENT_VERSION_HEADER,
  observe,
  SENTRY_EVENTS_PER_MINUTE,
  UNMATCHED_ROUTE,
} from './observe';
import type { RequestMetrics, RequestObservation } from './request-metrics';
import { noopTelemetry, type CaptureOptions, type ErrorTags, type Telemetry } from './telemetry';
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
  const errors: Array<{ error: unknown; tags: ErrorTags; options?: CaptureOptions }> = [];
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
    captureException: (error, tags, options) => errors.push({ error, tags, options }),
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
    // A 4xx is an answer, not a crash: only the 5xx reaches Sentry (P-1088: every unexpected
    // 5xx does, tagged with its reason).
    expect(errors).toHaveLength(1);
    expect((errors[0]?.error as Error).message).toBe('boom');
    expect(errors[0]?.tags).toEqual({
      request_id: broken.headers.get('x-request-id') ?? '',
      route: '/v1/broken',
      reason: 'internal',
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

  // P-1088 (TRX-864, 1MM-STD-13 section 7.5): every unexpected 5xx reaches Sentry, handled or
  // not, grouped by reason and route and capped per minute; an expected one never does.
  describe('Sentry for handled 5xx (P-1088)', () => {
    let clock = 0;
    const fiveXxApp = (metrics: RequestMetrics, telemetry: Telemetry) => {
      const app = new Hono<AppEnv>();
      app.use('*', requestContext(createLogger('error')));
      app.use('*', observe({ metrics, telemetry, now: () => clock }));
      app.onError(errorHandler);
      app.get('/v1/vendor', () => {
        throw new ProblemError('provider_error', {
          detail: 'vendor answered 500',
          permission: 'xmember',
        });
      });
      app.get('/v1/slow', () => {
        throw new ProblemError('provider_timeout');
      });
      app.get('/v1/internal', () => {
        throw new ProblemError('internal');
      });
      app.get('/v1/down', () => {
        throw new ProblemError('dependency_unavailable');
      });
      app.get('/v1/guard', (c) => problemResponse(c, 'dependency_unavailable'));
      app.get('/v1/closed', () => {
        throw new ProblemError(
          'dependency_unavailable',
          { detail: 'not open yet' },
          { expected: true },
        );
      });
      app.get('/v1/maintenance', (c) =>
        problemResponse(c, 'maintenance', { retry_after_seconds: 60 }),
      );
      app.get('/v1/limited', (c) => problemResponse(c, 'rate_limited', { retry_after_seconds: 3 }));
      return app;
    };

    test('each unexpected 5xx class is sent with its reason, route and fingerprint; ids and code only', async () => {
      clock = 0;
      const { metrics } = recorder();
      const { telemetry, errors } = fakeTelemetry();
      const app = fiveXxApp(metrics, telemetry);
      const paths = ['/v1/vendor', '/v1/slow', '/v1/internal', '/v1/down', '/v1/guard'];
      for (const path of paths) await app.request(path);
      expect(errors.map((e) => [e.tags.reason, e.tags.route, e.options?.fingerprint])).toEqual([
        ['provider_error', '/v1/vendor', ['provider_error', '/v1/vendor']],
        ['provider_timeout', '/v1/slow', ['provider_timeout', '/v1/slow']],
        ['internal', '/v1/internal', ['internal', '/v1/internal']],
        ['dependency_unavailable', '/v1/down', ['dependency_unavailable', '/v1/down']],
        ['dependency_unavailable', '/v1/guard', ['dependency_unavailable', '/v1/guard']],
      ]);
      const [vendor] = errors;
      expect((vendor?.error as Error).message).toBe('provider_error: vendor answered 500');
      expect((vendor?.error as Error).stack).toContain('observe.test.ts');
      // Never the problem's extension members.
      expect(vendor?.error).not.toBeInstanceOf(ProblemError);
      expect(
        JSON.stringify({ ...(vendor?.error as object), stack: (vendor?.error as Error).stack }),
      ).not.toContain('xmember');
      // A guard's direct answer has a stack too: the place that answered.
      expect((errors[4]?.error as Error).stack).toContain('problem.ts');
    });

    test('an expected 503 and maintenance are never sent; a 4xx neither (positive control: an unexpected one is)', async () => {
      clock = 0;
      const { telemetry, errors } = fakeTelemetry();
      const app = fiveXxApp(recorder().metrics, telemetry);
      expect((await app.request('/v1/closed')).status).toBe(503);
      expect((await app.request('/v1/maintenance')).status).toBe(503);
      expect((await app.request('/v1/limited')).status).toBe(429);
      expect(errors).toHaveLength(0);
      await app.request('/v1/down');
      expect(errors).toHaveLength(1);
    });

    test('at most 10 events per reason and route per minute; another route and the next minute count afresh', async () => {
      clock = 120_000;
      const { telemetry, errors } = fakeTelemetry();
      const app = fiveXxApp(recorder().metrics, telemetry);
      for (let i = 0; i < SENTRY_EVENTS_PER_MINUTE + 5; i += 1) await app.request('/v1/down');
      expect(errors).toHaveLength(SENTRY_EVENTS_PER_MINUTE);
      await app.request('/v1/guard');
      expect(errors).toHaveLength(SENTRY_EVENTS_PER_MINUTE + 1);
      clock += 59_000;
      await app.request('/v1/down');
      expect(errors).toHaveLength(SENTRY_EVENTS_PER_MINUTE + 1);
      clock += 1_000;
      await app.request('/v1/down');
      expect(errors).toHaveLength(SENTRY_EVENTS_PER_MINUTE + 2);
    });

    test('the rollup keeps the code of a problem answered directly (the errorCode bug)', async () => {
      clock = 0;
      const { metrics, seen } = recorder();
      const app = fiveXxApp(metrics, noopTelemetry);
      await app.request('/v1/limited');
      await app.request('/v1/guard');
      await app.request('/v1/closed');
      expect(seen.map((o) => [o.status, o.errorCode])).toEqual([
        [429, 'rate_limited'],
        [503, 'dependency_unavailable'],
        [503, 'dependency_unavailable'],
      ]);
    });
  });
});
