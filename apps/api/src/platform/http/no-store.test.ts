import { describe, expect, test } from 'bun:test';
import { streamSSE } from 'hono/streaming';
import { ProblemError } from '../errors';
import { cacheFor, CACHEABLE_ROUTES, isAllowedCacheValue, NO_STORE } from './cache';
import { createLogger } from '../logger';
import { defaultNoStore, requestContext } from './middleware';
import { errorHandler, notFoundHandler, problemResponse } from './problem';
import { createRouter } from './router';

// P-1116 (TRX-890): every response is `Cache-Control: no-store` unless an allow-listed route chose
// a cacheable value; 400 and over is always `no-store`. Each case runs with and without
// `defaultNoStore`: without it (the positive control) the response is not `no-store`, so the
// assertion with it is what the middleware does, not what the route already did.

const PUBLIC_60 = 'public, max-age=60';

const app = (withMiddleware: boolean) => {
  const router = createRouter();
  if (withMiddleware) router.use('*', defaultNoStore());
  router.use('*', requestContext(createLogger('error')));
  router.onError(errorHandler);
  router.notFound(notFoundHandler);
  // An early refusal by a later middleware, as the origin lock or a guard answers.
  router.use('/refused', async (c) => problemResponse(c, 'restricted'));
  // A rate limit that sets its own headers (and a cacheable value, to show it is overridden).
  router.use('/limited', async (c) => {
    c.header('Cache-Control', PUBLIC_60);
    return problemResponse(c, 'rate_limited');
  });
  router.get('/refused', (c) => c.json({ ok: true }));
  router.get('/limited', (c) => c.json({ ok: true }));
  router.get('/plain', (c) => c.json({ ok: true }));
  router.get('/own', (c) => {
    cacheFor(c, PUBLIC_60);
    return c.json({ ok: true });
  });
  router.get('/not-modified', (c) => {
    c.header('ETag', '"v1"');
    cacheFor(c, PUBLIC_60);
    return c.body(null, 304);
  });
  router.get('/set-then-threw', (c) => {
    cacheFor(c, PUBLIC_60);
    throw new ProblemError('dependency_unavailable');
  });
  router.get('/threw', () => {
    throw new Error('boom');
  });
  router.get('/error-with-header', (c) =>
    c.json({ reason: 'x' }, 409, { 'Cache-Control': PUBLIC_60 }),
  );
  router.get('/sse', (c) =>
    streamSSE(c, async (stream) => {
      await stream.writeSSE({ data: 'hello' });
    }),
  );
  return router;
};

const cacheOf = async (withMiddleware: boolean, path: string) => {
  const res = await app(withMiddleware).request(path);
  await res.text();
  return { status: res.status, cache: res.headers.get('cache-control') };
};

describe('defaultNoStore', () => {
  test('a plain 200 gets no-store', async () => {
    expect(await cacheOf(true, '/plain')).toEqual({ status: 200, cache: NO_STORE });
    expect(await cacheOf(false, '/plain')).toEqual({ status: 200, cache: null });
  });

  test("a route's own allow-listed value is kept", async () => {
    expect(await cacheOf(true, '/own')).toEqual({ status: 200, cache: PUBLIC_60 });
  });

  test('a 304 keeps its public value', async () => {
    expect(await cacheOf(true, '/not-modified')).toEqual({ status: 304, cache: PUBLIC_60 });
  });

  test('a route that set a cacheable value and then threw is no-store', async () => {
    expect(await cacheOf(true, '/set-then-threw')).toEqual({ status: 503, cache: NO_STORE });
    // Control: without the middleware the problem would carry the route's public value.
    expect(await cacheOf(false, '/set-then-threw')).toEqual({ status: 503, cache: PUBLIC_60 });
  });

  test('an early refusal by a later middleware is no-store', async () => {
    expect(await cacheOf(true, '/refused')).toEqual({ status: 403, cache: NO_STORE });
    expect(await cacheOf(false, '/refused')).toEqual({ status: 403, cache: null });
    expect(await cacheOf(true, '/limited')).toEqual({ status: 429, cache: NO_STORE });
    expect(await cacheOf(false, '/limited')).toEqual({ status: 429, cache: PUBLIC_60 });
  });

  test('a 400-or-over answer with its own cacheable value is forced to no-store', async () => {
    expect(await cacheOf(true, '/error-with-header')).toEqual({ status: 409, cache: NO_STORE });
    expect(await cacheOf(false, '/error-with-header')).toEqual({ status: 409, cache: PUBLIC_60 });
  });

  test('notFound and onError are no-store', async () => {
    expect(await cacheOf(true, '/nowhere')).toEqual({ status: 404, cache: NO_STORE });
    expect(await cacheOf(false, '/nowhere')).toEqual({ status: 404, cache: null });
    expect(await cacheOf(true, '/threw')).toEqual({ status: 500, cache: NO_STORE });
    expect(await cacheOf(false, '/threw')).toEqual({ status: 500, cache: null });
  });

  test("an SSE stream keeps Hono's no-cache and still streams", async () => {
    const res = await app(true).request('/sse');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(await res.text()).toContain('data: hello');
  });
});

describe('cacheFor', () => {
  const written = async (value: string) => {
    const router = createRouter();
    router.get('/x', (c) => {
      cacheFor(c, value);
      return c.json({});
    });
    return (await router.request('/x')).headers.get('cache-control');
  };

  test('writes a value the list allows', async () => {
    expect(await written(PUBLIC_60)).toBe(PUBLIC_60);
    expect(await written('private, max-age=60')).toBe('private, max-age=60');
    expect(await written('public, max-age=300')).toBe('public, max-age=300');
    expect(await written('no-cache')).toBe('no-cache');
  });

  test('writes no-store for a value no entry allows', async () => {
    for (const value of [
      'public, max-age=31536000, immutable',
      'max-age=60',
      'private',
      's-maxage=60',
    ]) {
      expect(await written(value)).toBe(NO_STORE);
    }
  });

  test('isAllowedCacheValue matches per operation', () => {
    expect(isAllowedCacheValue('GET /v1/plans', 'public, max-age=120')).toBe(true);
    expect(isAllowedCacheValue('GET /v1/plans', 'no-cache')).toBe(true);
    expect(isAllowedCacheValue('GET /v1/plans', 'public, max-age=x')).toBe(false);
    expect(isAllowedCacheValue('GET /v1/config', 'public, max-age=120')).toBe(false);
    expect(isAllowedCacheValue('GET /v1/me', PUBLIC_60)).toBe(false);
    expect(isAllowedCacheValue('toString', PUBLIC_60)).toBe(false);
  });

  test('the list is the ten operations of the P-1116 ruling', () => {
    expect(Object.keys(CACHEABLE_ROUTES).sort()).toEqual([
      'GET /admin/v1/network/stream',
      'GET /admin/v1/stream',
      'GET /public/v1/config',
      'GET /public/v1/i18n/{locale}',
      'GET /public/v1/legal/{kind}/versions',
      'GET /public/v1/plans',
      'GET /v1/abuse-rules/pack',
      'GET /v1/config',
      'GET /v1/i18n/{locale}',
      'GET /v1/plans',
    ]);
  });
});
