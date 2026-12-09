import { describe, expect, test } from 'bun:test';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler } from '../../../platform/http/problem';
import { createRouter } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import type { ReadOnlyGate } from '../application/read-only';
import { NEVER_READ_ONLY, readOnlyGuard, WRITE_METHODS } from './read-only';

// Rule 12 on the member surface: writes paused, reads open (MOD-02-API-04, TRX-135).
const app = (gate: ReadOnlyGate, exempt: string[] = []) => {
  const router = createRouter().basePath('/v1');
  router.use('*', requestContext(createLogger('error')));
  router.onError(errorHandler);
  router.use('*', readOnlyGuard(gate, exempt));
  router.get('/things', (c) => c.json({ ok: true }));
  for (const method of ['post', 'put', 'patch', 'delete'] as const) {
    router[method]('/things/:id', (c) => c.json({ ok: true }));
  }
  router.post('/reports', (c) => c.json({ ok: true }));
  return router;
};

const seen: (string | undefined)[] = [];
const readOnly: ReadOnlyGate = (platform) => {
  seen.push(platform);
  return Promise.resolve({ readOnly: true, retryAfterSeconds: 120 });
};

describe('readOnlyGuard', () => {
  test('every write method answers 503 maintenance with Retry-After (rule 12)', async () => {
    const answers = [];
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app(readOnly).request('/v1/things/1', {
        method,
        headers: { 'X-Client-Platform': 'android' },
      });
      const body = (await res.json()) as { reason: string; retry_after_seconds: number };
      answers.push([
        method,
        res.status,
        res.headers.get('retry-after'),
        body.reason,
        body.retry_after_seconds,
        seen.at(-1),
      ]);
    }
    expect(answers).toEqual(
      ['POST', 'PUT', 'PATCH', 'DELETE'].map((method) => [
        method,
        503,
        '120',
        'maintenance',
        120,
        'android',
      ]),
    );
  });

  test('reads keep working, and the gate is not asked', async () => {
    const before = seen.length;
    const res = await app(readOnly).request('/v1/things');
    expect(res.status).toBe(200);
    expect(seen.length).toBe(before);
    expect(WRITE_METHODS.has('GET')).toBe(false);
  });

  test('an unknown platform header reaches the gate as no platform', async () => {
    await app(readOnly).request('/v1/things/1', {
      method: 'POST',
      headers: { 'X-Client-Platform': 'desktop' },
    });
    expect(seen.at(-1)).toBeUndefined();
  });

  test('an exempt route and a path with no route are not paused', async () => {
    const exempt = app(readOnly, ['/v1/reports']);
    expect((await exempt.request('/v1/reports', { method: 'POST' })).status).toBe(200);
    expect((await exempt.request('/v1/things/1', { method: 'POST' })).status).toBe(503);
    expect((await exempt.request('/v1/nowhere', { method: 'POST' })).status).toBe(404);
  });

  test('outside read-only mode, and without the module, writes pass', async () => {
    const open: ReadOnlyGate = () => Promise.resolve({ readOnly: false });
    expect((await app(open).request('/v1/things/1', { method: 'POST' })).status).toBe(200);
    expect((await app(NEVER_READ_ONLY).request('/v1/things/1', { method: 'DELETE' })).status).toBe(
      200,
    );
  });
});
