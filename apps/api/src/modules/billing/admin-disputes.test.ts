import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import type { AuditContext } from '../admin-access';
import { mountAdminBillingRoutes, type DisputeStore } from './index';

// MOD-10-API-08b (P-0520): the admin dispute routes over stub guards and a stub store (the store,
// its audit rows and the hand-off are the integration test's).

const ADMIN = '00000000-0000-7000-8000-0000000000a1';
const SESSION = '00000000-0000-7000-8000-0000000000c3';
const ID = '00000000-0000-7000-8000-0000000000e5';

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

const dispute = {
  id: ID,
  transaction_id: '00000000-0000-7000-8000-0000000000d4',
  user_id: '00000000-0000-7000-8000-0000000000b2',
  provider_dispute_id: '9001',
  reason: 'Fraudulent transaction',
  amount_usd_cents: 975,
  status: 'needs_response',
  evidence_due_by: '2026-12-20T00:00:00.000Z',
  overdue: false,
  evidence_submitted_at: null,
  closed_at: null,
  decision: null,
  decided_by: null,
  decided_at: null,
  created_at: '2026-12-14T10:00:00.000Z',
} as const;

const recording = () => {
  const calls: { method: string; args: unknown[] }[] = [];
  const store: DisputeStore = {
    list: (...args) => {
      calls.push({ method: 'list', args });
      return Promise.resolve([dispute]);
    },
    get: (...args) => {
      calls.push({ method: 'get', args });
      return Promise.resolve(null);
    },
    view: (...args) => {
      calls.push({ method: 'view', args });
      return Promise.resolve(
        args[1] === ID
          ? {
              ...dispute,
              evidence: [],
              transaction: {
                kind: 'purchase',
                status: 'succeeded',
                amount_usd_cents: 975,
                product_code: 'premium_monthly',
                occurred_at: null,
              },
            }
          : null,
      );
    },
    buildEvidence: (...args) => {
      calls.push({ method: 'buildEvidence', args });
      return Promise.resolve({
        ...dispute,
        evidence: [],
        transaction: {
          kind: 'purchase',
          status: 'succeeded',
          amount_usd_cents: 975,
          product_code: 'premium_monthly',
          occurred_at: null,
        },
      });
    },
    decide: (...args) => {
      calls.push({ method: 'decide', args });
      if (args[1] !== ID) return Promise.reject(new ProblemError('not_found'));
      return Promise.resolve({
        ...dispute,
        decision: args[2].action === 'accept' ? 'accepted' : 'declined',
        decided_by: ADMIN,
        decided_at: '2026-12-15T10:00:00.000Z',
      });
    },
  };
  return { store, calls };
};

const appWith = (disputes?: DisputeStore) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const admin = createRouter().basePath('/admin/v1') as Router;
  mountAdminBillingRoutes(admin, {
    guards,
    idempotency: createMemoryIdempotencyStore(),
    ...(disputes ? { disputes } : {}),
  });
  app.route('/', admin);
  return app as unknown as Router;
};

const post = (
  app: Router,
  path: string,
  body: unknown,
  headers: Record<string, string> = { 'Idempotency-Key': crypto.randomUUID() },
) =>
  app.request(`/admin/v1/billing/disputes/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('admin disputes', () => {
  test('the list passes its filters; the detail answers the dispute or 404', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    const list = await app.request(
      `/admin/v1/billing/disputes?status=needs_response&transaction_id=${dispute.transaction_id}`,
    );
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ items: [dispute] });
    expect(calls[0]).toEqual({
      method: 'list',
      args: [{ status: 'needs_response', transactionId: dispute.transaction_id }],
    });
    expect((await app.request(`/admin/v1/billing/disputes/${ID}`)).status).toBe(200);
    const missing = await app.request(`/admin/v1/billing/disputes/${crypto.randomUUID()}`);
    expect(missing.status).toBe(404);
    expect((await app.request('/admin/v1/billing/disputes?status=open')).status).toBe(422);
    // P-1042 (TRX-818): the detail is the audited view (member.view), never the plain read.
    expect(calls.some((c) => c.method === 'get')).toBe(false);
    const views = calls.filter((c) => c.method === 'view');
    expect(views.map((c) => c.args[1])).toEqual([ID, expect.any(String)]);
    expect(views[0]!.args[0] as AuditContext).toMatchObject({
      actorKind: 'admin',
      adminId: ADMIN,
      permissionKey: 'billing.read',
    });
  });

  test('accept and decline: the decision with its reason as billing.disputes (202)', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    const accepted = await post(app, `${ID}/accept`, { reason: 'the member made the charge' });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ id: ID, decision: 'accepted' });
    const declined = await post(app, `${ID}/submit`, {
      reason: 'the plan was used all month',
      comment: 'Service delivered and used daily.',
    });
    expect(declined.status).toBe(202);
    const decisions = calls.filter((c) => c.method === 'decide');
    expect(decisions.map((c) => [c.args[1], c.args[2]])).toEqual([
      [ID, { action: 'accept' }],
      [ID, { action: 'decline', comment: 'Service delivered and used daily.' }],
    ]);
    expect(decisions[0]!.args[0] as AuditContext).toMatchObject({
      actorKind: 'admin',
      adminId: ADMIN,
      sessionId: SESSION,
      permissionKey: 'billing.disputes',
      reason: 'the member made the charge',
    });
  });

  test('refusals: the permission, the body, the idempotency key, the store’s answer, no store', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    const denied = await post(
      app,
      `${ID}/accept`,
      { reason: 'the member made the charge' },
      { 'Idempotency-Key': crypto.randomUUID(), 'x-test-deny': 'billing.disputes' },
    );
    expect(denied.status).toBe(403);
    const deniedRead = await app.request('/admin/v1/billing/disputes', {
      headers: { 'x-test-deny': 'billing.read' },
    });
    expect(deniedRead.status).toBe(403);
    for (const [path, body] of [
      [`${ID}/accept`, {}],
      [`${ID}/accept`, { reason: 'the member made the charge', extra: true }],
      [`${ID}/submit`, { reason: 'the plan was used all month' }],
      [`${ID}/submit`, { reason: 'the plan was used all month', comment: 'no' }],
      [`${ID}/submit`, { reason: 'the plan was used all month', comment: 'x'.repeat(501) }],
    ] as const) {
      expect((await post(app, path, body)).status).toBe(422);
    }
    expect(
      (await post(app, `${ID}/accept`, { reason: 'the member made the charge' }, {})).status,
    ).toBe(400);
    expect(
      (await post(app, `${crypto.randomUUID()}/accept`, { reason: 'the member made the charge' }))
        .status,
    ).toBe(404);
    expect(calls.filter((c) => c.method === 'decide')).toHaveLength(1);
    const bare = appWith();
    expect((await bare.request('/admin/v1/billing/disputes')).status).toBe(503);
    expect(
      (await post(bare, `${ID}/accept`, { reason: 'the member made the charge' })).status,
    ).toBe(503);
  });

  test('the evidence pack is built with a reason as billing.disputes; a decline passes its sections', async () => {
    const { store, calls } = recording();
    const app = appWith(store);
    const built = await post(app, `${ID}/evidence-pack`, { reason: 'reviewing the chargeback' });
    expect(built.status).toBe(200);
    expect(await built.json()).toMatchObject({ id: ID, evidence: [] });
    const build = calls.find((c) => c.method === 'buildEvidence')!;
    expect(build.args[1]).toBe(ID);
    expect(build.args[0] as AuditContext).toMatchObject({
      permissionKey: 'billing.disputes',
      reason: 'reviewing the chargeback',
    });
    const declined = await post(app, `${ID}/submit`, {
      reason: 'the plan was used all month',
      comment: 'Service delivered and used daily.',
      sections: ['receipt', 'service'],
    });
    expect(declined.status).toBe(202);
    expect(calls.find((c) => c.method === 'decide')!.args[2]).toEqual({
      action: 'decline',
      comment: 'Service delivered and used daily.',
      sections: ['receipt', 'service'],
    });
    for (const body of [{}, { reason: 'x' }, { reason: 'reviewing the chargeback', extra: 1 }]) {
      expect((await post(app, `${ID}/evidence-pack`, body)).status).toBe(422);
    }
    expect(
      (
        await post(app, `${ID}/submit`, {
          reason: 'the plan was used all month',
          comment: 'Service delivered.',
          sections: ['receipt', 'invoice_pdf'],
        })
      ).status,
    ).toBe(422);
    const denied = await post(
      app,
      `${ID}/evidence-pack`,
      { reason: 'reviewing the chargeback' },
      { 'Idempotency-Key': crypto.randomUUID(), 'x-test-deny': 'billing.disputes' },
    );
    expect(denied.status).toBe(403);
  });
});
