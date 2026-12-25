import { describe, expect, test } from 'bun:test';
import type { AdminInvestorGrant } from '@1minitman/contracts';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import type { PublicFormDeps } from '../public-forms';
import {
  grantsOpen,
  mountInvestorDocumentOpenRoute,
  mountInvestorGrantsAdminRoutes,
  type GrantsStore,
  type OpenStore,
} from '.';

// Investor document grants (MOD-15-API-06 grants, P-0871; TRX-646) over stub guards and recording
// stores: every admin route under `investors.grant_access`, the reason as audit context, 404 for
// an unknown document, 503 without a store; the open on the token pipeline answering a download
// with `no-store`, the store's refusals as 404 and 410. The database side is
// investor-grants.integration.test.ts's and change-set-0291's.

const ADMIN = '0190a000-0000-7000-8000-0000000000d1';
const DOC = '0190a000-0000-7000-8000-0000000000a1';
const GRANT_ID = '0190a000-0000-7000-8000-0000000000b1';
const REASON = 'Approved after the call with the fund';
const SITE = 'https://1minitman.test';
const TOKEN = 'a'.repeat(43);

const grant: AdminInvestorGrant = {
  id: GRANT_ID,
  document_id: DOC,
  contact_submission_id: null,
  contact_reference: null,
  approved_by: ADMIN,
  link_expires_at: '2027-01-01T00:00:00.000Z',
  open_count: 0,
  opened_at: null,
  last_opened_at: null,
  revoked_at: null,
  revoked_by: null,
  created_at: '2026-12-24T10:00:00.000Z',
};

describe('investor grant admin routes (P-0871)', () => {
  const guarded: string[] = [];
  const guards: AdminGuards = {
    requireAdmin: (permission) =>
      createMiddleware<AppEnv>(async (c, next) => {
        guarded.push(permission);
        if (c.req.header('x-test-deny') === permission) return problemResponse(c, 'permission');
        c.set('admin', { adminId: ADMIN, sessionId: 's' });
        await next();
      }),
    requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
  };
  const recording = () => {
    const calls: unknown[][] = [];
    const store: GrantsStore = {
      list: (...args) => (
        calls.push(['list', ...args]),
        Promise.resolve(args[0] === DOC ? [grant] : null)
      ),
      create: (...args) => (calls.push(['create', ...args]), Promise.resolve(grant)),
      revoke: (...args) => (
        calls.push(['revoke', ...args]),
        Promise.resolve({ ...grant, revoked_at: '2026-12-24T11:00:00.000Z', revoked_by: ADMIN })
      ),
    };
    return { calls, store };
  };
  const appWith = (store?: GrantsStore) => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountInvestorGrantsAdminRoutes(admin, {
      guards,
      idempotency: createMemoryIdempotencyStore(),
      ...(store ? { store } : {}),
    });
    app.route('/', admin);
    return app as unknown as Router;
  };
  const send = (app: Router, method: string, path: string, body?: unknown) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  test('list, grant and revoke, each under investors.grant_access; the reason reaches the store as audit context', async () => {
    guarded.length = 0;
    const { calls, store } = recording();
    const app = appWith(store);
    const list = await send(app, 'GET', `/cms/investors/${DOC}/grants`);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ items: [grant] });
    const made = await send(app, 'POST', `/cms/investors/${DOC}/grants`, {
      recipient_email: 'Fund@Example.test',
      reason: REASON,
    });
    expect(made.status).toBe(201);
    expect(await made.json()).toEqual(grant);
    const revoked = await send(app, 'POST', `/cms/investors/${DOC}/grants/${GRANT_ID}/revoke`, {
      reason: REASON,
    });
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as AdminInvestorGrant).revoked_by).toBe(ADMIN);
    expect(guarded).toEqual([
      'investors.grant_access',
      'investors.grant_access',
      'investors.grant_access',
    ]);
    expect(calls[1]).toEqual([
      'create',
      expect.objectContaining({
        adminId: ADMIN,
        permissionKey: 'investors.grant_access',
        reason: REASON,
      }),
      DOC,
      { recipientEmail: 'Fund@Example.test' },
    ]);
    expect(calls[2]).toEqual([
      'revoke',
      expect.objectContaining({ reason: REASON }),
      DOC,
      GRANT_ID,
      REASON,
    ]);
  });

  test('an unknown document is 404; no reason, a bad address or an extra field is 422; the store is never asked to write', async () => {
    const { calls, store } = recording();
    const app = appWith(store);
    expect((await send(app, 'GET', `/cms/investors/${GRANT_ID}/grants`)).status).toBe(404);
    for (const bad of [
      { recipient_email: 'fund@example.test' },
      { recipient_email: 'not-an-address', reason: REASON },
      { recipient_email: 'fund@example.test', reason: REASON, link: 'x' },
    ]) {
      expect((await send(app, 'POST', `/cms/investors/${DOC}/grants`, bad)).status).toBe(422);
    }
    expect(calls.filter((call) => call[0] !== 'list')).toEqual([]);
  });

  test('without the permission, 403 and no store; without a store, 503', async () => {
    const { calls, store } = recording();
    const denied = await appWith(store).request(`/admin/v1/cms/investors/${DOC}/grants`, {
      headers: { 'x-test-deny': 'investors.grant_access' },
    });
    expect(denied.status).toBe(403);
    expect(calls).toEqual([]);
    expect((await send(appWith(), 'GET', `/cms/investors/${DOC}/grants`)).status).toBe(503);
  });

  test('W09 placeholder copy: production refuses grants; every other environment grants', () => {
    expect(grantsOpen('production')).toBe(false);
    expect(grantsOpen('staging')).toBe(true);
    expect(grantsOpen('local')).toBe(true);
  });
});

describe('POST /public/v1/investor-documents/open (P-0871)', () => {
  const setup = async (store?: OpenStore) => {
    const policies = createPolicyStore(staticPolicySource([]));
    await policies.reload();
    const forms = {
      siteConfig: {
        read: () => Promise.reject(new Error('not read here')),
        formGate: () => Promise.resolve({ open: true }),
      },
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
      idempotency: createMemoryIdempotencyStore(),
      allowedOrigins: [SITE],
    } as unknown as PublicFormDeps;
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const site = createRouter().basePath('/public/v1') as Router;
    mountInvestorDocumentOpenRoute(site, { forms, ...(store ? { store } : {}) });
    app.route('/', site);
    return (body: unknown) =>
      app.request('/public/v1/investor-documents/open', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE,
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify(body),
      });
  };

  test('a download, no-store; the store gets the token', async () => {
    const tokens: string[] = [];
    const open = await setup({
      open: (token) => (
        tokens.push(token),
        Promise.resolve({
          url: 'https://r2.example.test/doc',
          expiresAt: new Date('2027-01-01T00:00:00Z'),
        })
      ),
    });
    const res = await open({ token: TOKEN });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      url: 'https://r2.example.test/doc',
      expires_at: '2027-01-01T00:00:00.000Z',
    });
    expect(tokens).toEqual([TOKEN]);
  });

  test("the store's refusals are the route's: 404 token_invalid, 410 token_expired; a malformed token 422; no store 503", async () => {
    for (const [code, detail, status] of [
      ['not_found', 'token_invalid', 404],
      ['expired', 'token_expired', 410],
    ] as const) {
      const open = await setup({ open: () => Promise.reject(new ProblemError(code, { detail })) });
      const res = await open({ token: TOKEN });
      expect(res.status).toBe(status);
      expect(((await res.json()) as { detail?: string }).detail).toBe(detail);
    }
    const open = await setup({ open: () => Promise.reject(new Error('never')) });
    expect((await open({ token: 'short' })).status).toBe(422);
    expect((await (await setup())({ token: TOKEN })).status).toBe(503);
  });
});
