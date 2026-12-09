import { describe, expect, test } from 'bun:test';
import { testAppDeps } from '../platform/observability/test-support';
import { createSurfaceRouter } from './index';

// The member surface pauses every write in read-only mode, including routes a module adds later
// (MOD-02 rule 12, MOD-02-API-04).
describe('the member surface', () => {
  const surface = (readOnly: boolean) => {
    const router = createSurfaceRouter('member', {
      ...testAppDeps().surfaces,
      readOnlyGate: () =>
        Promise.resolve(readOnly ? { readOnly: true, retryAfterSeconds: 30 } : { readOnly: false }),
    });
    router.post('/probe', (c) => c.json({ ok: true }));
    return router;
  };

  test('a write answers 503 maintenance while read-only mode is on', async () => {
    const res = await surface(true).request('/v1/probe', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
  });

  test('and passes when it is off', async () => {
    expect((await surface(false).request('/v1/probe', { method: 'POST' })).status).toBe(200);
  });

  test('the admin surface is never paused', async () => {
    const admin = createSurfaceRouter('admin', {
      ...testAppDeps().surfaces,
      readOnlyGate: () => Promise.resolve({ readOnly: true, retryAfterSeconds: 30 }),
    });
    admin.post('/probe', (c) => c.json({ ok: true }));
    expect((await admin.request('/admin/v1/probe', { method: 'POST' })).status).toBe(200);
  });
});
