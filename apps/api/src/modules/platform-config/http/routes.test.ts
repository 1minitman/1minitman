import { describe, expect, test } from 'bun:test';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler } from '../../../platform/http/problem';
import { createRouter } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import type { ConfigBootstrapReader } from '../application/bootstrap';
import { mountConfigRoute, unwiredConfigBootstrap } from './routes';

// `GET /v1/config` through the router: the query schema, the cache header and the 503. The
// bootstrap's rules are tested in application/bootstrap.test.ts; this reader echoes its query.
const queries: unknown[] = [];
const echo: ConfigBootstrapReader = (query) => {
  queries.push(query);
  return Promise.resolve({ update: { state: 'recommended' } } as never);
};
describe('GET /v1/config', () => {
  const app = (reader: ConfigBootstrapReader) => {
    const router = createRouter().basePath('/v1');
    router.use('*', requestContext(createLogger('error')));
    router.onError(errorHandler);
    return mountConfigRoute(router as never, reader);
  };

  test('200 with the bootstrap and a 60 s public cache', async () => {
    const response = await app(echo).request(
      '/v1/config?platform=ios&version=1.5.0&os_version=17.4',
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    const body = (await response.json()) as { update: { state: string } };
    expect(body.update.state).toBe('recommended');
    expect(queries.at(-1)).toEqual({ platform: 'ios', version: '1.5.0', osVersion: '17.4' });
  });

  test('os_version is passed on only when sent', async () => {
    await app(echo).request('/v1/config?platform=web&version=2.0.0');
    expect(queries.at(-1)).toEqual({ platform: 'web', version: '2.0.0' });
  });

  test.each([
    'platform=desktop&version=1.0.0',
    'platform=ios&version=1.0',
    'platform=ios&version=01.0.0',
    'platform=ios',
    'version=1.0.0',
    'platform=ios&version=1.0.0&os_version=17.4.1.1',
  ])('422 validation for %s', async (query) => {
    const response = await app(echo).request(`/v1/config?${query}`);
    expect(response.status).toBe(422);
    expect(((await response.json()) as { reason: string }).reason).toBe('validation');
  });

  test('without the module: 503 dependency_unavailable', async () => {
    const response = await app(unwiredConfigBootstrap).request(
      '/v1/config?platform=ios&version=1.0.0',
    );
    expect(response.status).toBe(503);
    expect(((await response.json()) as { reason: string }).reason).toBe('dependency_unavailable');
  });
});
