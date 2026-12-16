import { describe, expect, test } from 'bun:test';
import { createMemberGuards } from '../../platform/auth/member';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import type { Logger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import type { Reports } from './application/reports';
import { mountReportRoutes } from './http/report-routes';

// MOD-09-API-04 (P-0486), the routes: rule 6's daily limit (`reports.user`), the Idempotency-Key
// replay, the member states admitted (plan §7), and 503 while the service is not wired.

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const logger = quiet as unknown as Logger;
const ME = '00000000-0000-4000-8000-000000000001';
const THEM = '00000000-0000-4000-8000-000000000002';
const SESSION = '00000000-0000-4000-8000-000000000009';

const body = {
  subject_type: 'user',
  reported_user_id: THEM,
  context: 'spec_profile',
  reason_key: 'harass',
};

const app = async (options: { reports?: Reports; status?: string; perDay?: number } = {}) => {
  const policies = createPolicyStore(
    staticPolicySource([
      {
        key: 'reports.user',
        scope: 'account',
        maxRequests: options.perDay ?? 20,
        windowSeconds: 86_400,
        lockoutSeconds: null,
        algorithm: 'sliding_window',
        isActive: true,
      },
    ]),
  );
  await policies.reload();
  const guards = createMemberGuards({
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === 'me' ? { memberId: ME, sessionId: SESSION, clientKind: 'app' } : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(true) },
    accountStatus: { statusOf: () => Promise.resolve((options.status ?? 'active') as never) },
  });
  const root = createRouter();
  root.use('*', requestContext(logger));
  root.onError(errorHandler);
  root.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountReportRoutes(v1, {
    guards,
    rateLimits: { policies, limiter: createMemoryRateLimiter() },
    idempotency: createMemoryIdempotencyStore(),
    ...(options.reports ? { reports: options.reports } : {}),
  });
  root.route('/', v1);
  return root;
};

const counting = () => {
  let filed = 0;
  const reports: Reports = {
    file: async () => {
      filed += 1;
      return { public_ref: `R-${filed}`, status: 'open' };
    },
    listMine: async () => ({ items: [], next_cursor: null, prev_cursor: null, has_more: false }),
  };
  return { reports, filed: () => filed };
};

const post = (target: Awaited<ReturnType<typeof app>>, key?: string, payload: unknown = body) =>
  target.request('/v1/reports', {
    method: 'POST',
    headers: {
      authorization: 'Bearer me',
      'content-type': 'application/json',
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: JSON.stringify(payload),
  });

describe('MOD-09-API-04: the report routes', () => {
  test('rule 6: reports.user allows the day’s reports and answers 429 after them', async () => {
    const service = counting();
    const target = await app({ reports: service.reports, perDay: 2 });
    expect((await post(target)).status).toBe(201);
    expect((await post(target)).status).toBe(201);
    const limited = await post(target);
    expect(limited.status).toBe(429);
    expect(service.filed()).toBe(2);
  });

  test('an Idempotency-Key replay answers the first report and files nothing more', async () => {
    const service = counting();
    const target = await app({ reports: service.reports });
    const key = crypto.randomUUID();
    const first = await post(target, key);
    const again = await post(target, key);
    expect(first.status).toBe(201);
    expect(await again.json()).toEqual(await first.json());
    expect(service.filed()).toBe(1);
    expect((await post(target, key, { ...body, reason_key: 'fake' })).status).toBe(409);
  });

  test('restricted and suspended members can report; a banned one cannot', async () => {
    for (const [status, code] of [
      ['active', 201],
      ['restricted', 201],
      ['suspended', 201],
      ['banned', 403],
    ] as const) {
      const target = await app({ reports: counting().reports, status });
      expect({ status, code: (await post(target)).status }).toEqual({ status, code });
    }
  });

  test('the own list answers 200; both routes answer 503 while the service is not wired', async () => {
    const wired = await app({ reports: counting().reports });
    const list = await wired.request('/v1/me/reports', { headers: { authorization: 'Bearer me' } });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      items: [],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    });
    const bare = await app();
    expect((await post(bare)).status).toBe(503);
    expect(
      (await bare.request('/v1/me/reports', { headers: { authorization: 'Bearer me' } })).status,
    ).toBe(503);
  });
});
