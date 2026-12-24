import { describe, expect, test } from 'bun:test';
import { createRoute, z } from '@hono/zod-openapi';
import { PROBLEM_TYPE_PREFIX } from '@1minitman/contracts';
import * as contractRoutes from '@1minitman/contracts/routes';
import {
  PROBLEM_CODES_EXTENSION,
  problemResponses,
  RATE_LIMIT_POLICY_EXTENSION,
} from '@1minitman/contracts/routes';
import { createApp } from '../../app';
import { openApiDeps, OPENAPI_DEFAULT_VERSION } from '../../cli/openapi-documents';
import { READ_ONLY_EXEMPT_ROUTES, readOnlyGuard } from '../../modules/platform-config';
import { surfaceContext } from '../../surfaces';
import { derivedCodes, deriveResponses, routeKeyOf } from './derive-responses';
import { errorHandler } from './problem';
import { createRouter } from './router';

// The answers the platform adds to a route (P-0630, TRX-414): each rule is proven against the
// code that gives the answer, and the route constants stay as authored.

const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });
const codeOf = async (res: Response) =>
  String(((await res.json()) as { type?: string }).type ?? '').slice(PROBLEM_TYPE_PREFIX.length);
const declared = (route: { responses: Record<string | number, unknown> }, status: number) =>
  ((route.responses[status] as Record<string, unknown> | undefined)?.[PROBLEM_CODES_EXTENSION] ??
    []) as string[];

const withBody = createRoute({
  method: 'post',
  path: '/things/{id}',
  request: {
    params: z.object({ id: z.uuid() }),
    body: { content: json(z.object({ name: z.string() })), required: true },
  },
  responses: { ...problemResponses('not_found'), 200: { description: 'Done.' } },
});

describe('the answers the platform adds (P-0630)', () => {
  test('422 validation: the router refuses a request that fails its schemas', async () => {
    const app = createRouter();
    app.openapi(withBody, (c) => c.body(null, 200));
    const res = await app.request('/things/not-a-uuid', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(res.status).toBe(422);
    expect(await codeOf(res)).toBe('validation');
    expect(declared(deriveResponses(withBody), 422)).toContain('validation');
  });

  test('400 bad_request: a JSON body that does not parse', async () => {
    const app = createRouter();
    // As createApp: the platform's error handler maps Hono's 400 to `bad_request`.
    app.onError(errorHandler);
    app.openapi(withBody, (c) => c.body(null, 200));
    const res = await app.request('/things/00000000-0000-7000-8000-000000000001', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe('bad_request');
    expect(declared(deriveResponses(withBody), 400)).toContain('bad_request');
  });

  test('429 rate_limited: a route with a rate-limit policy, as the rateLimit middleware answers', () => {
    const limited = { ...withBody, [RATE_LIMIT_POLICY_EXTENSION]: 'login.ip' };
    expect(declared(deriveResponses(limited), 429)).toEqual(['rate_limited']);
    expect(derivedCodes({ ...withBody, [RATE_LIMIT_POLICY_EXTENSION]: null })).not.toContain(
      'rate_limited',
    );
  });

  test('404 not_found: an admin route that requires a permission, as the pipeline’s scope step answers (P-0969)', () => {
    const permissioned = { ...withBody, [contractRoutes.ADMIN_PERMISSION_EXTENSION]: 'users.read' };
    expect(declared(deriveResponses(permissioned, { surface: 'admin' }), 404)).toEqual([
      'not_found',
    ]);
    // No permission (a session-only route), or another surface: nothing added.
    expect(
      derivedCodes(
        { ...withBody, [contractRoutes.ADMIN_PERMISSION_EXTENSION]: null },
        { surface: 'admin' },
      ),
    ).not.toContain('not_found');
    expect(derivedCodes(permissioned, { surface: 'member' })).not.toContain('not_found');
  });

  test('503 maintenance: the member read-only guard, on writes outside its exempt list', async () => {
    const guard = readOnlyGuard(() => Promise.resolve({ readOnly: true, retryAfterSeconds: 60 }));
    const app = createRouter(surfaceContext('member')).basePath('/v1');
    app.use('*', guard);
    app.openapi(withBody, (c) => c.body(null, 200));
    const res = await app.request('/v1/things/00000000-0000-7000-8000-000000000001', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(res.status).toBe(503);
    expect(await codeOf(res)).toBe('maintenance');
    const member = { ...surfaceContext('member'), basePath: '/v1' };
    expect(declared(deriveResponses(withBody, member), 503)).toContain('maintenance');
    // A read, another surface, and every exempt route declare no maintenance.
    expect(derivedCodes({ ...withBody, method: 'get' }, member)).not.toContain('maintenance');
    expect(derivedCodes(withBody, { surface: 'admin', basePath: '/admin/v1' })).not.toContain(
      'maintenance',
    );
    for (const exempt of READ_ONLY_EXEMPT_ROUTES) {
      const path = exempt.slice('/v1'.length).replace(/:([a-z_]+)/g, '{$1}');
      expect(routeKeyOf('/v1', path)).toBe(exempt);
      expect(derivedCodes({ ...withBody, path }, member)).not.toContain('maintenance');
    }
  });

  test('403 ip_blocked: the IP rule check, on the member and public surfaces and under /webhooks only (P-0771)', () => {
    const get = { ...withBody, method: 'get' };
    expect(declared(deriveResponses(get, { surface: 'member', basePath: '/v1' }), 403)).toContain(
      'ip_blocked',
    );
    expect(derivedCodes(get, { surface: 'public', basePath: '/public/v1' })).toContain(
      'ip_blocked',
    );
    expect(derivedCodes(get, { basePath: '/webhooks' })).toContain('ip_blocked');
    // The admin surface is MOD-01's check, which answers ip_not_allowed.
    expect(derivedCodes(get, { surface: 'admin', basePath: '/admin/v1' })).not.toContain(
      'ip_blocked',
    );
    expect(derivedCodes(get)).not.toContain('ip_blocked');
  });

  test('a derived code joins a problem response the route already declares, never removes one', () => {
    const route = createRoute({
      method: 'post',
      path: '/x',
      request: { body: { content: json(z.object({})) } },
      responses: {
        ...problemResponses('validation', 'illegal_state'),
        204: { description: 'Done.' },
      },
    });
    const derived = deriveResponses(route);
    expect(declared(derived, 422)).toEqual(['validation']);
    expect(declared(derived, 400)).toEqual(['bad_request']);
    expect(declared(derived, 409)).toEqual(declared(route, 409));
    expect(derived.responses[204]).toBe(route.responses[204]);
    expect(deriveResponses({ ...route, request: undefined }).responses).toBe(route.responses);
  });

  test('deriving and registering leave a fresh route as authored (no change in place)', () => {
    // A route no earlier test or file has registered, so an in-place change cannot hide behind
    // an earlier, idempotent derivation (review of #624).
    const fresh = () =>
      createRoute({
        method: 'post',
        path: '/fresh/{id}',
        request: {
          params: z.object({ id: z.uuid() }),
          body: { content: json(z.object({ name: z.string() })), required: true },
        },
        responses: { ...problemResponses('not_found'), 200: { description: 'Done.' } },
        [RATE_LIMIT_POLICY_EXTENSION]: 'login.ip',
      });
    const route = fresh();
    const authored = JSON.stringify(route.responses);
    const member = { ...surfaceContext('member'), basePath: '/v1' };
    const derived = deriveResponses(route, member);
    expect(Object.keys(derived.responses)).toEqual(
      expect.arrayContaining(['400', '422', '429', '503']),
    );
    expect(JSON.stringify(route.responses)).toBe(authored);
    expect(route.responses).not.toHaveProperty('422');
    expect(declared(route, 404)).toEqual(['not_found']);
    createRouter(surfaceContext('member'))
      .basePath('/v1')
      .openapi(route, (c) => c.body(null, 200));
    expect(JSON.stringify(route.responses)).toBe(authored);
    expect(JSON.stringify(route.responses)).toBe(JSON.stringify(fresh().responses));
  });

  test("a route's own 500 is kept when a derived problem response is added", () => {
    const own500 = { description: 'The route’s own failure.', content: json(z.object({})) };
    const route = createRoute({
      method: 'post',
      path: '/own-500',
      request: { body: { content: json(z.object({ name: z.string() })), required: true } },
      responses: { 200: { description: 'Done.' }, 500: own500 },
    });
    const derived = deriveResponses(route);
    expect(declared(derived, 422)).toEqual(['validation']);
    expect(declared(derived, 400)).toEqual(['bad_request']);
    expect(derived.responses[500]).toBe(own500);
  });

  test('the route constants stay as authored after the whole app registers them', () => {
    const before = JSON.stringify(
      Object.values(contractRoutes).filter(
        (value) => typeof value === 'object' && value !== null && 'responses' in value,
      ),
    );
    createApp(openApiDeps(OPENAPI_DEFAULT_VERSION));
    const after = JSON.stringify(
      Object.values(contractRoutes).filter(
        (value) => typeof value === 'object' && value !== null && 'responses' in value,
      ),
    );
    expect(after).toBe(before);
  });
});
