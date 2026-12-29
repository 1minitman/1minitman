import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import type { BillingHistoryPage, MemberBilling } from '@1minitman/contracts';
import {
  createMemberGuards,
  denyAllMemberAuthPorts,
  type AccountStatus,
} from '../../../platform/auth';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import {
  createMemoryRateLimiter,
  type RateLimitPolicy,
  type RateLimits,
} from '../../../platform/rate-limit';
import type { ObjectRef, ObjectStorage } from '../../../platform/storage';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from '../../member-identity/infrastructure/token-access';
import type { MemberBillingStore } from '../infrastructure/member-billing-store';
import {
  BILLING_READS_POLICY,
  BILLING_RESTORE_POLICY,
  mountMemberBillingRoutes,
} from './member-billing-routes';

// BL1, BL2 and the receipt link (MOD-10-API-05a) over a fake store and storage, behind the real
// member guard. The store's SQL is proved in member-billing.integration.test.ts.

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const access = createAccessTokens(
  accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!,
  accessTokenIssuer('local'),
);
const guardsFor = (status: AccountStatus) =>
  createMemberGuards({
    ...denyAllMemberAuthPorts(),
    tokens: access,
    denyList: { isDenied: () => Promise.resolve(false) },
    accountStatus: { statusOf: () => Promise.resolve(status) },
  });

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const SESSION = '01936f8e-0000-7000-8000-000000000003';
const INVOICE = '01936f8e-0000-7000-8000-0000000000f1';
const bearer = `Bearer ${access.issue({ memberId: MEMBER, sessionId: SESSION, clientKind: 'app' }).token}`;

const BILLING: MemberBilling = {
  plan: 'gold',
  banner: 'active',
  subscription: {
    plan: 'gold',
    status: 'active',
    billed_via: 'flutterwave',
    current_period_end: '2027-01-10T00:00:00.000Z',
    cancel_at_period_end: false,
    grace_ends_at: null,
    trial_end: null,
    scheduled_plan: null,
    scheduled_change_at: null,
  },
  payment_method: { brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2028 },
  trial: null,
  store_manage_url: null,
};
const PAGE: BillingHistoryPage = {
  items: [],
  next_cursor: null,
  prev_cursor: null,
  has_more: false,
};

const fakes = (over: Partial<MemberBillingStore> = {}) => {
  const calls: unknown[][] = [];
  const signed: [ObjectRef, unknown][] = [];
  const billing: MemberBillingStore = {
    billing: (...args) => (calls.push(['billing', ...args]), Promise.resolve(BILLING)),
    history: (...args) => (calls.push(['history', ...args]), Promise.resolve(PAGE)),
    invoiceKey: (...args) => (
      calls.push(['invoiceKey', ...args]),
      Promise.resolve({ key: 'invoices/2026/R00001.pdf' })
    ),
    requestRestore: (...args) => (
      calls.push(['requestRestore', ...args]),
      Promise.resolve({ billing: BILLING, recorded: true })
    ),
    ...over,
  };
  const storage = {
    presignDownload: (ref: ObjectRef, options: unknown) => {
      signed.push([ref, options]);
      return { url: 'https://r2.test.invalid/signed', expiresAt: new Date('2026-12-14T12:05:00Z') };
    },
  } as unknown as ObjectStorage;
  return { calls, signed, billing, storage };
};

/** `policy` (default `billing.reads`) at `max` a window, or no row (no limit). */
const limits = (max?: number, policy = BILLING_READS_POLICY): RateLimits => {
  const row = max
    ? ({
        key: policy,
        scope: 'account',
        maxRequests: max,
        windowSeconds: 60,
        lockoutSeconds: null,
        algorithm: 'fixed_window',
        isActive: true,
      } as RateLimitPolicy)
    : undefined;
  return {
    policies: {
      get: (key) => (key === policy ? row : undefined),
      reload: () => Promise.resolve(),
      loaded: true,
    },
    limiter: createMemoryRateLimiter(),
  };
};

const appWith = (
  fake: ReturnType<typeof fakes> | null,
  status: AccountStatus = 'active',
  withStorage = true,
  rateLimits: RateLimits = limits(),
  linkSeconds?: () => Promise<number>,
) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountMemberBillingRoutes(v1, {
    guards: guardsFor(status),
    rateLimits,
    ...(fake ? { billing: fake.billing } : {}),
    ...(fake && withStorage
      ? {
          invoices: {
            storage: fake.storage,
            bucket: 'exports',
            ...(linkSeconds ? { linkSeconds } : {}),
          },
        }
      : {}),
  });
  app.route('/', v1);
  return app;
};

const get = (app: ReturnType<typeof appWith>, path: string, auth: string | null = bearer) =>
  app.request(`/v1${path}`, { headers: auth ? { authorization: auth } : {} });
const reason = async (res: Response) =>
  ((await res.json()) as { type: string }).type.split(':').pop();

describe('GET /v1/me/billing', () => {
  test("answers the member's billing, never cached", async () => {
    const fake = fakes();
    const res = await get(appWith(fake), '/me/billing');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(BILLING);
    expect(fake.calls).toEqual([['billing', MEMBER]]);
  });

  test('401 without a token; 503 without a store', async () => {
    expect((await get(appWith(fakes()), '/me/billing', null)).status).toBe(401);
    expect((await get(appWith(null), '/me/billing')).status).toBe(503);
  });
});

describe('GET /v1/me/billing/history', () => {
  test('passes the page query and answers the page, never cached', async () => {
    const fake = fakes();
    const res = await get(appWith(fake), '/me/billing/history?limit=25');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(PAGE);
    expect(fake.calls).toEqual([['history', MEMBER, { limit: 25 }]]);
  });

  test('a page size other than 25, 50 or 100 is a 422', async () => {
    const res = await get(appWith(fakes()), '/me/billing/history?limit=7');
    expect(res.status).toBe(422);
  });
});

describe('GET /v1/me/invoices/{id}/pdf', () => {
  test('the link lives storage.download_url_seconds when it is read (P-0993)', async () => {
    const fake = fakes();
    const res = await get(
      appWith(fake, 'active', true, limits(), () => Promise.resolve(90)),
      `/me/invoices/${INVOICE}/pdf`,
    );
    expect(res.status).toBe(200);
    expect(fake.signed).toEqual([
      [
        { bucket: 'exports', key: 'invoices/2026/R00001.pdf' },
        { responseContentType: 'application/pdf', expiresInSeconds: 90 },
      ],
    ]);
  });

  test("signs a short-lived PDF link to the member's own rendered receipt", async () => {
    const fake = fakes();
    const res = await get(appWith(fake), `/me/invoices/${INVOICE}/pdf`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      url: 'https://r2.test.invalid/signed',
      expires_at: '2026-12-14T12:05:00.000Z',
    });
    expect(fake.calls).toEqual([['invoiceKey', MEMBER, INVOICE]]);
    expect(fake.signed).toEqual([
      [
        { bucket: 'exports', key: 'invoices/2026/R00001.pdf' },
        { responseContentType: 'application/pdf' },
      ],
    ]);
  });

  test('404 not_found for any other invoice; 409 not_rendered; 422 for a bad id', async () => {
    const missing = await get(
      appWith(fakes({ invoiceKey: () => Promise.resolve('not_found') })),
      `/me/invoices/${INVOICE}/pdf`,
    );
    expect(missing.status).toBe(404);
    expect(await reason(missing)).toBe('not_found');
    const unrendered = await get(
      appWith(fakes({ invoiceKey: () => Promise.resolve({ key: null }) })),
      `/me/invoices/${INVOICE}/pdf`,
    );
    expect(unrendered.status).toBe(409);
    expect(await reason(unrendered)).toBe('not_rendered');
    expect((await get(appWith(fakes()), '/me/invoices/not-a-uuid/pdf')).status).toBe(422);
  });

  test('a rendered receipt without storage set answers 503, and signs nothing', async () => {
    const fake = fakes();
    const res = await get(appWith(fake, 'active', false), `/me/invoices/${INVOICE}/pdf`);
    expect(res.status).toBe(503);
    expect(fake.signed).toEqual([]);
  });
});

describe('billing.reads', () => {
  test('each read route is limited per member: over the limit, 429 and the store is not read', async () => {
    for (const path of ['/me/billing', '/me/billing/history', `/me/invoices/${INVOICE}/pdf`]) {
      const fake = fakes();
      const app = appWith(fake, 'active', true, limits(1));
      const first = await get(app, path);
      expect(first.status).toBe(200);
      expect(first.headers.get('ratelimit-limit')).toBe('1');
      const second = await get(app, path);
      expect(second.status).toBe(429);
      expect(await reason(second)).toBe('rate_limited');
      expect(fake.calls).toHaveLength(1);
    }
  });
});

describe('POST /v1/billing/restore (P-0511)', () => {
  const post = (app: ReturnType<typeof appWith>, auth: string | null = bearer) =>
    app.request('/v1/billing/restore', {
      method: 'POST',
      headers: auth ? { authorization: auth } : {},
    });

  test('records the restore for the signed-in member and answers 202 with BL1, never cached', async () => {
    const fake = fakes();
    const res = await post(appWith(fake));
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ restore: 'requested', billing: BILLING });
    expect(fake.calls).toEqual([['requestRestore', MEMBER]]);
  });

  test('a restore already recorded this hour is answered already_requested, not run again', async () => {
    const fake = fakes({
      requestRestore: () => Promise.resolve({ billing: BILLING, recorded: false }),
    });
    const res = await post(appWith(fake));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ restore: 'already_requested', billing: BILLING });
  });

  test('401 without a token; 503 without a store', async () => {
    const fake = fakes();
    expect((await post(appWith(fake), null)).status).toBe(401);
    expect(fake.calls).toEqual([]);
    expect((await post(appWith(null))).status).toBe(503);
  });

  test('billing.restore limits it per member: over the limit, 429 and nothing is recorded', async () => {
    const fake = fakes();
    const app = appWith(fake, 'active', true, limits(1, BILLING_RESTORE_POLICY));
    expect((await post(app)).status).toBe(202);
    const second = await post(app);
    expect(second.status).toBe(429);
    expect(await reason(second)).toBe('rate_limited');
    expect(fake.calls).toHaveLength(1);
    // The reads keep their own limit: the restore policy does not touch them.
    expect((await get(app, '/me/billing')).status).toBe(200);
  });

  test('the reads limit does not apply to restore', async () => {
    const fake = fakes();
    const app = appWith(fake, 'active', true, limits(1));
    expect((await post(app)).status).toBe(202);
    expect((await post(app)).status).toBe(202);
  });
});

describe('P-1245 (TRX-1019): billing stays readable while restricted or suspended', () => {
  const READS = ['/me/billing', '/me/billing/history', `/me/invoices/${INVOICE}/pdf`];
  const post = (app: ReturnType<typeof appWith>) =>
    app.request('/v1/billing/restore', { method: 'POST', headers: { authorization: bearer } });

  test('restricted: every read and the restore answer as for an active member', async () => {
    const fake = fakes();
    const app = appWith(fake, 'restricted');
    for (const path of READS) expect((await get(app, path)).status).toBe(200);
    const restore = await post(app);
    expect(restore.status).toBe(202);
    expect(await restore.json()).toEqual({ restore: 'requested', billing: BILLING });
  });

  test('suspended: every read answers; the restore is refused 403 suspended, nothing recorded', async () => {
    const fake = fakes();
    const app = appWith(fake, 'suspended');
    for (const path of READS) expect((await get(app, path)).status).toBe(200);
    const restore = await post(app);
    expect(restore.status).toBe(403);
    expect(await reason(restore)).toBe('suspended');
    expect(fake.calls.filter(([call]) => call === 'requestRestore')).toEqual([]);
  });

  test('banned stays refused on every route (positive control)', async () => {
    const fake = fakes();
    const app = appWith(fake, 'banned');
    for (const path of READS) {
      const res = await get(app, path);
      expect(res.status).toBe(403);
      expect(await reason(res)).toBe('suspended');
    }
    expect((await post(app)).status).toBe(403);
    expect(fake.calls).toEqual([]);
  });
});
