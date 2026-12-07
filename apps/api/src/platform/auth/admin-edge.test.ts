import { describe, expect, test } from 'bun:test';
import type { Environment } from '@1minitman/contracts';
import { requestContext } from '../http/middleware';
import { errorHandler } from '../http/problem';
import { createRouter } from '../http/router';
import { createLogger } from '../logger';
import { ADMIN_EDGE_HEADER, adminEdgeGate } from './admin-edge';

const SECRET = 'admin-edge-secret-for-tests-only-0123456789';

const appIn = (appEnv: Environment, secret = SECRET) => {
  const app = createRouter();
  app.onError(errorHandler);
  app.use('*', requestContext(createLogger('error')));
  app.use('/admin/v1/*', adminEdgeGate({ appEnv, secret }));
  app.get('/admin/v1/ping', (c) => c.json({ ok: true }));
  return app;
};

describe('adminEdgeGate (TRX-009, MOD-01-API-01)', () => {
  test.each(['dev', 'demo', 'staging', 'production'] as const)(
    '%s: a request forwarded by the admin edge reaches /admin/v1',
    async (appEnv) => {
      const res = await appIn(appEnv).request('/admin/v1/ping', {
        headers: { [ADMIN_EDGE_HEADER]: SECRET },
      });
      expect(res.status).toBe(200);
    },
  );

  test('the API host does not expose /admin/v1: no header is 404 not_found', async () => {
    const res = await appIn('staging').request('/admin/v1/ping');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ reason: 'not_found' });
  });

  test('a wrong value is 404, compared in constant time', async () => {
    const res = await appIn('production').request('/admin/v1/ping', {
      headers: { [ADMIN_EDGE_HEADER]: `${SECRET}x` },
    });
    expect(res.status).toBe(404);
  });

  test('an empty secret closes the surface rather than opening it', async () => {
    const res = await appIn('staging', '').request('/admin/v1/ping', {
      headers: { [ADMIN_EDGE_HEADER]: '' },
    });
    expect(res.status).toBe(404);
  });

  test('local refuses nothing: the console dev server proxies /admin/v1', async () => {
    const res = await appIn('local', '').request('/admin/v1/ping');
    expect(res.status).toBe(200);
  });
});
