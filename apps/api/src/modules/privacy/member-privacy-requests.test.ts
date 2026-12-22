import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type AccountStatus, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimits,
} from '../../platform/rate-limit';
import { mountMemberPrivacyRequestRoutes } from './http/member-privacy-request-routes';
import {
  privacyRequestRefusal,
  type MemberPrivacyRequest,
  type MemberPrivacyRequests,
} from './infrastructure/member-privacy-request-store';

// P-0802 (TRX-577, GAP-MOD16-63): `POST` and `GET /v1/me/privacy-requests` over a fake store; the
// database's own refusals are proved in packages/db's change-set-0233 and the PostgreSQL test.

const MEMBER = '01900000-0000-7000-8000-000000000001';
const SESSION = '01900000-0000-7000-8000-000000000002';

const MADE: MemberPrivacyRequest = {
  public_ref: 'PR-7',
  kind: 'access',
  field: null,
  status: 'open',
  created_at: '2026-12-22T00:00:00.000Z',
  due_at: '2027-01-21T00:00:00.000Z',
  completed_at: null,
};

const POLICY = {
  key: 'privacy.request',
  scope: 'account' as const,
  maxRequests: 5,
  windowSeconds: 86_400,
  lockoutSeconds: null,
  algorithm: 'sliding_window' as const,
  isActive: true,
};

const fakeStore = (refuse?: Error) => {
  const opened: { memberId: string; kind: string; field: string | null }[] = [];
  const store: MemberPrivacyRequests = {
    open: (memberId, input) => {
      opened.push({ memberId, ...input });
      return refuse ? Promise.reject(refuse) : Promise.resolve({ ...MADE, ...input });
    },
    list: (memberId) => Promise.resolve(memberId === MEMBER ? [MADE] : []),
  };
  return { store, opened };
};

const memberApp = async (
  requests: MemberPrivacyRequests | undefined,
  options: { status?: AccountStatus; limit?: boolean } = {},
) => {
  const ports: MemberAuthPorts = {
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === 'good' ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' } : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(true) },
    accountStatus: { statusOf: () => Promise.resolve(options.status ?? 'active') },
  };
  const policies = createPolicyStore(staticPolicySource(options.limit ? [POLICY] : []));
  await policies.reload();
  const rateLimits: RateLimits = { policies, limiter: createMemoryRateLimiter() };
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  mountMemberPrivacyRequestRoutes(app, {
    guards: createMemberGuards(ports),
    rateLimits,
    idempotency: createMemoryIdempotencyStore(),
    ...(requests ? { requests } : {}),
  });
  const post = (body: unknown, key: string | null = crypto.randomUUID()) =>
    app.request('/v1/me/privacy-requests', {
      method: 'POST',
      headers: {
        authorization: 'Bearer good',
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(body),
    });
  const get = () =>
    app.request('/v1/me/privacy-requests', { headers: { authorization: 'Bearer good' } });
  return { post, get };
};

const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe('POST /v1/me/privacy-requests (P-0802)', () => {
  test('opens a request for the signed-in member: 201 with its reference, kind, state and dates', async () => {
    const { store, opened } = fakeStore();
    const { post } = await memberApp(store);
    const res = await post({ kind: 'access' });
    expect(res.status).toBe(201);
    expect(await json(res)).toEqual({ ...MADE });
    expect(opened).toEqual([{ memberId: MEMBER, kind: 'access', field: null }]);
  });

  test('rectify names its field from the closed list; other kinds name none', async () => {
    const { store, opened } = fakeStore();
    const { post } = await memberApp(store);
    expect((await post({ kind: 'rectify', field: 'birth_date' })).status).toBe(201);
    expect((await post({ kind: 'rectify', field: 'other' })).status).toBe(201);
    for (const body of [
      { kind: 'rectify' },
      { kind: 'rectify', field: 'name' },
      { kind: 'access', field: 'birth_date' },
      { kind: 'export' },
      { kind: 'erase_sensitive' },
      { kind: 'access', note: 'free text' },
    ]) {
      expect({ body, status: (await post(body)).status }).toEqual({ body, status: 422 });
    }
    expect(opened.map((o) => o.field)).toEqual(['birth_date', 'other']);
  });

  test('suspended and banned members ask here; a scheduled deletion or an onboarding account is refused by the guard', async () => {
    for (const status of ['active', 'restricted', 'suspended', 'banned'] as const) {
      const { post } = await memberApp(fakeStore().store, { status });
      expect({ status, code: (await post({ kind: 'erase_account' })).status }).toEqual({
        status,
        code: 201,
      });
    }
    for (const [status, reason] of [
      ['deletion_pending', 'deletion_state'],
      ['onboarding', 'onboarding_incomplete'],
    ] as const) {
      const { post } = await memberApp(fakeStore().store, { status });
      const res = await post({ kind: 'access' });
      expect({ status, reason: (await json(res)).reason }).toEqual({ status, reason });
    }
  });

  test('a request of that kind still open is 409 privacy_request_open', async () => {
    const { post } = await memberApp(fakeStore(new ProblemError('privacy_request_open')).store);
    const res = await post({ kind: 'object' });
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ reason: 'privacy_request_open' });
  });

  test('needs an Idempotency-Key; a resend answers the first result and opens nothing more', async () => {
    const { store, opened } = fakeStore();
    const { post } = await memberApp(store);
    expect((await post({ kind: 'access' }, null)).status).toBe(400);
    const key = crypto.randomUUID();
    const first = await post({ kind: 'access' }, key);
    const again = await post({ kind: 'access' }, key);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(opened).toHaveLength(1);
  });

  test('privacy.request: the sixth request in a day is 429', async () => {
    const { post } = await memberApp(fakeStore().store, { limit: true });
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) codes.push((await post({ kind: 'access' })).status);
    expect(codes).toEqual([201, 201, 201, 201, 201, 429]);
  });

  test('without the store, 503 after the guard', async () => {
    const { post, get } = await memberApp(undefined);
    expect((await post({ kind: 'access' })).status).toBe(503);
    expect((await get()).status).toBe(503);
  });
});

describe('GET /v1/me/privacy-requests (P-0802)', () => {
  test("the member's own requests, with no DPO notes, handler or evidence", async () => {
    const { get } = await memberApp(fakeStore().store, { status: 'banned' });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ items: [MADE] });
  });
});

describe('the store refusals (migration 0233)', () => {
  const refusal = (code: string, message = '') =>
    privacyRequestRefusal(Object.assign(new Error(message), { code }))?.code;

  test('P0001 open, 55000 sla missing or account state, 22023 validation; others pass on', () => {
    expect(refusal('P0001', 'privacy request open')).toBe('privacy_request_open');
    expect(refusal('55000', 'sla missing')).toBe('dependency_unavailable');
    expect(refusal('55000', 'account state')).toBe('deletion_state');
    expect(refusal('22023', 'field')).toBe('validation');
    expect(refusal('42501')).toBeUndefined();
  });

  test("the database error inside drizzle's wrapper (its cause) is read too (reviewer, #794)", () => {
    const wrapped = (message: string) =>
      privacyRequestRefusal(
        Object.assign(new Error('Failed query: select … params: …'), {
          cause: Object.assign(new Error(message), { code: '55000' }),
        }),
      )?.code;
    expect(wrapped('sla missing')).toBe('dependency_unavailable');
    expect(wrapped('account state')).toBe('deletion_state');
  });
});
