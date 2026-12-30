import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { ProblemError } from '../../platform/errors';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import { defaultAccessAction, mountAdminBillingRoutes, type RefundReads } from './index';

// MOD-10-API-08a (P-0519): the admin refund routes over stub guards and a stub approval engine
// (the engine, the executor and the database are the integration test's).

const ADMIN = '00000000-0000-7000-8000-0000000000a1';
const SESSION = '00000000-0000-7000-8000-0000000000c3';
const TX = '00000000-0000-7000-8000-0000000000d4';

const guards: AdminGuards = {
  requireAdmin: (permission) =>
    createMiddleware<AppEnv>(async (c, next) => {
      if (c.req.header('x-test-deny') === permission) {
        // As the real guard refuses (P-0953): a problem body, with its request_id.
        throw new ProblemError('permission', { permission });
      }
      c.set('admin', { adminId: ADMIN, sessionId: SESSION });
      await next();
    }),
  requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
};

const refund = {
  id: '00000000-0000-7000-8000-0000000000e5',
  public_ref: 'RF-1',
  transaction_id: TX,
  amount_usd_cents: 100,
  reason: 'duplicate',
  status: 'pending',
  initiated_by: 'admin',
  admin_id: ADMIN,
  approval_id: null,
  provider_refund_id: null,
  access_action: 'revoke_now',
  failure_message: null,
  attempts: 0,
  store_guided: false,
  attention: null,
  created_at: '2026-12-14T10:00:00.000Z',
  completed_at: null,
  member: { id: '00000000-0000-7000-8000-0000000000a1', nickname: 'Ada' },
  product: 'premium_monthly',
  provider: 'flutterwave',
};

const appWith = (deps: { approvals?: unknown; reads?: RefundReads }) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const admin = createRouter().basePath('/admin/v1') as Router;
  mountAdminBillingRoutes(admin, {
    guards,
    idempotency: createMemoryIdempotencyStore(),
    ...(deps as object),
  });
  app.route('/', admin);
  return app;
};

const post = (app: Router, body: unknown, headers: Record<string, string> = {}) =>
  app.request('/admin/v1/billing/refunds', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
      ...headers,
    },
    body: JSON.stringify(body),
  });

const body = {
  transaction_id: TX,
  amount_usd_cents: 100,
  refund_reason: 'duplicate',
  reason: 'the member paid twice for one plan',
};

describe('admin refunds', () => {
  test('a request goes to the approval engine as billing.refund.create on the transaction (202)', async () => {
    const asked: unknown[] = [];
    const approvals = {
      request: (actor: unknown, request: unknown) => {
        asked.push({ actor, request });
        return Promise.resolve({
          ok: true,
          approvalId: '00000000-0000-7000-8000-0000000000f6',
          expiresAt: new Date('2026-12-15T10:00:00Z'),
        });
      },
    };
    const app = appWith({ approvals }) as unknown as Router;
    const res = await post(app, { ...body, access_action: 'keep_until_period_end' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      approval_id: '00000000-0000-7000-8000-0000000000f6',
      status: 'pending',
      expires_at: '2026-12-15T10:00:00.000Z',
    });
    expect(asked).toMatchObject([
      {
        actor: { adminId: ADMIN, sessionId: SESSION },
        request: {
          action: 'billing.refund.create',
          targetId: TX,
          change: {
            amount_usd_cents: 100,
            refund_reason: 'duplicate',
            access_action: 'keep_until_period_end',
          },
          reason: body.reason,
        },
      },
    ]);
  });

  test('refusals: the engine answers store_billed; no approvals or reads wired is 503; a bad body is 422', async () => {
    const refusing = {
      request: () =>
        Promise.resolve({
          ok: false,
          code: 'store_billed',
          details: { detail: 'Apple refunds it.' },
        }),
    };
    const res = await post(appWith({ approvals: refusing }) as unknown as Router, body);
    expect([res.status, ((await res.json()) as { reason: string }).reason]).toEqual([
      409,
      'store_billed',
    ]);
    const none = appWith({}) as unknown as Router;
    expect((await post(none, body)).status).toBe(503);
    expect((await none.request('/admin/v1/billing/refunds')).status).toBe(503);
    expect(
      (
        await post(appWith({ approvals: refusing }) as unknown as Router, {
          ...body,
          refund_reason: 'store_refund',
        })
      ).status,
    ).toBe(422);
    expect(
      (await post(appWith({}) as unknown as Router, body, { 'x-test-deny': 'billing.refund' }))
        .status,
    ).toBe(403);
  });

  test('P-1301: confirm_unmatched_renewal reaches the engine only when true; its renewal_unmatched_review is 409', async () => {
    const asked: { change: Record<string, unknown> }[] = [];
    const approvals = {
      request: (_actor: unknown, request: { change: Record<string, unknown> }) => {
        asked.push(request);
        return Promise.resolve(
          request.change.confirm_unmatched_renewal === true
            ? {
                ok: true,
                approvalId: '00000000-0000-7000-8000-0000000000f6',
                expiresAt: new Date('2026-12-15T10:00:00Z'),
              }
            : { ok: false, code: 'renewal_unmatched_review', details: { detail: 'Check first.' } },
        );
      },
    };
    const app = appWith({ approvals }) as unknown as Router;
    const refused = await post(app, body);
    expect([refused.status, ((await refused.json()) as { reason: string }).reason]).toEqual([
      409,
      'renewal_unmatched_review',
    ]);
    expect((await post(app, { ...body, confirm_unmatched_renewal: true })).status).toBe(202);
    expect((await post(app, { ...body, confirm_unmatched_renewal: false })).status).toBe(409);
    expect(asked.map((r) => r.change.confirm_unmatched_renewal)).toEqual([
      undefined,
      true,
      undefined,
    ]);
  });

  test('reads: the list by transaction or status, one refund, and 404', async () => {
    const filters: unknown[] = [];
    const reads: RefundReads = {
      list: (filter, page) => {
        filters.push([filter, page]);
        return Promise.resolve({ items: [refund], next_cursor: null, has_more: false });
      },
      get: (id) => Promise.resolve(id === refund.id ? refund : null),
    };
    const app = appWith({ reads }) as unknown as Router;
    const list = await app.request(`/admin/v1/billing/refunds?transaction_id=${TX}&status=pending`);
    expect([list.status, await list.json()]).toEqual([
      200,
      { items: [refund], next_cursor: null, has_more: false },
    ]);
    await app.request('/admin/v1/billing/refunds');
    // P-0939: A20's filters and the page, passed on as given; 100 a page by default, as before.
    await app.request(
      '/admin/v1/billing/refunds?reason=goodwill&provider=google_play&initiated_by=system' +
        '&created_from=2026-12-01T00:00:00Z&created_to=2026-12-31T00:00:00Z' +
        '&amount_min_usd_cents=0&amount_max_usd_cents=500&limit=25&cursor=abc',
    );
    expect(filters).toEqual([
      [{ transactionId: TX, status: 'pending' }, { limit: 100 }],
      [{}, { limit: 100 }],
      [
        {
          reason: 'goodwill',
          provider: 'google_play',
          initiatedBy: 'system',
          createdFrom: '2026-12-01T00:00:00Z',
          createdTo: '2026-12-31T00:00:00Z',
          amountMin: 0,
          amountMax: 500,
        },
        { limit: 25, cursor: 'abc' },
      ],
    ]);
    expect([
      (await app.request('/admin/v1/billing/refunds?limit=30')).status,
      (await app.request('/admin/v1/billing/refunds?provider=paypal')).status,
    ]).toEqual([422, 422]);
    const one = await app.request(`/admin/v1/billing/refunds/${refund.id}`);
    expect([one.status, await one.json()]).toEqual([200, refund]);
    expect((await app.request(`/admin/v1/billing/refunds/${TX}`)).status).toBe(404);
  });

  // P-0939 (TRX-714, GAP-MOD10-117): A20's retry of a failed refund.
  test("retry: billing.refund.retry on the refund's transaction (202); an unknown refund 404; the engine's duplicate 409 names the one waiting", async () => {
    const asked: unknown[] = [];
    const reads: RefundReads = {
      list: () => Promise.resolve({ items: [], next_cursor: null, has_more: false }),
      get: (id) => Promise.resolve(id === refund.id ? refund : null),
    };
    const approvals = {
      request: (_actor: unknown, request: unknown) => {
        asked.push(request);
        return Promise.resolve(
          asked.length === 1
            ? {
                ok: true,
                approvalId: '00000000-0000-7000-8000-0000000000f7',
                expiresAt: new Date('2026-12-15T10:00:00Z'),
              }
            : {
                ok: false,
                code: 'duplicate',
                details: { detail: 'A retry of this refund is waiting for approval.' },
              },
        );
      },
    };
    const app = appWith({ approvals, reads }) as unknown as Router;
    const retry = (
      id: string,
      payload: unknown = { reason: 'the provider was down at the time' },
    ) =>
      app.request(`/admin/v1/billing/refunds/${id}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(payload),
      });
    const first = await retry(refund.id);
    expect([first.status, ((await first.json()) as { approval_id: string }).approval_id]).toEqual([
      202,
      '00000000-0000-7000-8000-0000000000f7',
    ]);
    expect(asked).toEqual([
      {
        action: 'billing.refund.retry',
        targetId: TX,
        change: { refund_id: refund.id },
        reason: 'the provider was down at the time',
      },
    ]);
    const second = await retry(refund.id);
    expect([second.status, ((await second.json()) as { reason: string }).reason]).toEqual([
      409,
      'duplicate',
    ]);
    expect((await retry(TX)).status).toBe(404);
    expect((await retry(refund.id, {})).status).toBe(422);
  });

  test('GAP-MOD10-65: by default a plan is revoked now, the badge left to MOD-06', () => {
    expect([defaultAccessAction('subscription'), defaultAccessAction('one_off')]).toEqual([
      'revoke_now',
      'not_applicable',
    ]);
  });
});
