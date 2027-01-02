import { describe, expect, spyOn, test } from 'bun:test';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../../platform/idempotency';
import { createLogger } from '../../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../../platform/rate-limit';
import { createFormTokens, type PublicFormDeps } from '../../public-forms';
import type {
  ConsentReceiptInput,
  ConsentReceiptOutcome,
  ConsentReceiptStore,
} from '../infrastructure/consent-receipt-store';
import type { AdminGuards } from '../../../platform/auth';
import type {
  AdminConsentReceiptReads,
  ConsentReceiptQuery,
} from '../infrastructure/consent-receipt-store';
import {
  CONSENT_RECEIPTS_FORM,
  mountAdminConsentReceiptRoutes,
  mountConsentReceiptRoutes,
} from './consent-receipt-routes';

// `POST /public/v1/consent-receipts` (MOD-16-API-06, P-0706; TRX-484; rule 24; coordinator
// rulings Q1–Q4 and Q6 of 21 Dec 2026) on the form pipeline's light half. The store is a stub
// (its SQL is consent-receipts.integration.test.ts's; 0219 is change-set-0219's).

const SITE = 'https://1minitman.test';
const RECEIPT = '0193f6a2-5c1e-7b4a-9d2e-3f4a5b6c7d8e';

const recording = (outcome: ConsentReceiptOutcome = 'recorded') => {
  const calls: ConsentReceiptInput[] = [];
  const store: ConsentReceiptStore = {
    record: (input) => (calls.push(input), Promise.resolve(outcome)),
  };
  return { store, calls };
};

const setup = async (
  options: { store?: ConsentReceiptStore; maintenance?: boolean; level?: 'debug' | 'error' } = {},
) => {
  const gated: string[] = [];
  const policies = createPolicyStore(staticPolicySource([]));
  await policies.reload();
  const forms: PublicFormDeps = {
    siteConfig: {
      read: () => Promise.reject(new Error('not read here')),
      // Maintenance as `exempt_forms` has it after 0219: the consent receipts stay open.
      formGate: (form) => {
        gated.push(form);
        return Promise.resolve(
          options.maintenance && form !== CONSENT_RECEIPTS_FORM
            ? { open: false, retryAfterSeconds: 60 }
            : { open: true },
        );
      },
    },
    rateLimits: { policies, limiter: createMemoryRateLimiter() },
    idempotency: createMemoryIdempotencyStore(),
    allowedOrigins: [SITE],
    tokens: createFormTokens(Buffer.alloc(32, 3).toString('base64')),
    timings: () => Promise.resolve({ minSubmitSeconds: 3, tokenTtlSeconds: 3600 }),
  };
  const app = createRouter();
  app.use('*', requestContext(createLogger(options.level ?? 'error')));
  app.onError(errorHandler);
  const site = createRouter().basePath('/public/v1') as Router;
  mountConsentReceiptRoutes(site, { forms, ...(options.store ? { store: options.store } : {}) });
  app.route('/', site);
  const post = (body: unknown, headers: Record<string, string | undefined> = {}) => {
    const all: Record<string, string> = {};
    for (const [k, v] of Object.entries({
      'Content-Type': 'application/json',
      Origin: SITE,
      'Idempotency-Key': crypto.randomUUID(),
      ...headers,
    })) {
      if (v !== undefined) all[k] = v;
    }
    return app.request('/public/v1/consent-receipts', {
      method: 'POST',
      headers: all,
      body: JSON.stringify(body),
    });
  };
  return { post, gated };
};

const body = (extra: Record<string, unknown> = {}) => ({
  receipt_id: RECEIPT,
  choices: { analytics: true, marketing: true },
  policy_version: '1.2',
  locale: 'en',
  ...extra,
});

describe('consent receipt route', () => {
  test('204, no-store, and the store given the choice; no form token needed', async () => {
    const { store, calls } = recording();
    const { post } = await setup({ store });
    const res = await post(body());
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(calls).toEqual([
      {
        receiptId: RECEIPT,
        choices: { analytics: true, marketing: true },
        policyVersion: '1.2',
        gpc: false,
        locale: 'en',
      },
    ]);
  });

  test('GPC from the body or from Sec-GPC: 1 reaches the store as gpc true; another header value does not', async () => {
    const { store, calls } = recording();
    const { post } = await setup({ store });
    expect((await post(body({ gpc: true }))).status).toBe(204);
    expect((await post(body(), { 'Sec-GPC': '1' })).status).toBe(204);
    expect((await post(body(), { 'Sec-GPC': '0' })).status).toBe(204);
    expect(calls.map((c) => c.gpc)).toEqual([true, true, false]);
  });

  test('a receipt id already recorded: the same 204 (never 409)', async () => {
    const { store } = recording('already_recorded');
    const { post } = await setup({ store });
    const res = await post(body());
    expect(res.status).toBe(204);
  });

  test('a version no published cookie policy has had: 422 not_allowed on policy_version', async () => {
    const { store } = recording('unknown_version');
    const { post } = await setup({ store });
    const res = await post(body({ policy_version: '9.9' }));
    expect(res.status).toBe(422);
    const problem = (await res.json()) as { errors: { path: string; code: string }[] };
    expect(problem.errors).toEqual([
      expect.objectContaining({ path: 'policy_version', code: 'not_allowed' }),
    ]);
  });

  test('422 and the store untouched: no receipt id, a malformed version, an unknown locale, an extra field', async () => {
    const { store, calls } = recording();
    const { post } = await setup({ store });
    for (const bad of [
      body({ receipt_id: undefined }),
      body({ policy_version: 'v1' }),
      body({ locale: 'de' }),
      body({ ip: '203.0.113.9' }),
      body({ choices: { analytics: true } }),
    ]) {
      expect((await post(bad)).status).toBe(422);
    }
    expect(calls).toEqual([]);
  });

  test('the pipeline: no Origin 403, a foreign Origin 403, no Idempotency-Key 400 or 422, not JSON 415', async () => {
    const { store, calls } = recording();
    const { post } = await setup({ store });
    expect((await post(body(), { Origin: undefined })).status).toBe(403);
    expect((await post(body(), { Origin: 'https://evil.test' })).status).toBe(403);
    expect([400, 422]).toContain((await post(body(), { 'Idempotency-Key': undefined })).status);
    expect((await post(body(), { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect(calls).toEqual([]);
  });

  test('open during website maintenance: the gate is asked for consent_receipts (0219)', async () => {
    const { store, calls } = recording();
    const { post, gated } = await setup({ store, maintenance: true });
    expect((await post(body())).status).toBe(204);
    expect(gated).toEqual([CONSENT_RECEIPTS_FORM]);
    expect(calls).toHaveLength(1);
  });

  test('no store: 503', async () => {
    const { post } = await setup();
    expect((await post(body())).status).toBe(503);
  });

  test('the log lines name no address and no user agent', async () => {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    const error = spyOn(console, 'error').mockImplementation(
      (line: string) => void lines.push(line),
    );
    try {
      const { store } = recording();
      const { post } = await setup({ store, level: 'debug' });
      await post(body(), {
        'User-Agent': 'AgentProbe/7.7',
        'CF-Connecting-IP': '203.0.113.77',
        'X-Forwarded-For': '203.0.113.78',
      });
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    expect(lines.length).toBeGreaterThan(0);
    const all = lines.join('\n');
    expect(all).not.toContain('AgentProbe');
    expect(all).not.toContain('203.0.113.');
  });
});

// P-1494 (TRX-1269): the admin list's exact receipt id. The guard is a pass-through here (the
// admin surface's own tests hold `privacy.requests`); the SQL is the integration test's.
describe('admin consent receipts list: receipt_id', () => {
  const setupAdmin = () => {
    const calls: ConsentReceiptQuery[] = [];
    const reads: AdminConsentReceiptReads = {
      list: (query) => (
        calls.push(query),
        Promise.resolve({ items: [], next_cursor: null, prev_cursor: null, has_more: false })
      ),
    };
    const guards = {
      requireAdmin: () => async (_c: unknown, next: () => Promise<void>) => next(),
    } as unknown as AdminGuards;
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountAdminConsentReceiptRoutes(admin, { guards, reads });
    app.route('/', admin);
    return { calls, get: (query: string) => app.request(`/admin/v1/consent-receipts${query}`) };
  };

  test('an exact id reaches the reads in lower case, beside the other filters', async () => {
    const { calls, get } = setupAdmin();
    const response = await get(`?receipt_id=${RECEIPT.toUpperCase()}&gpc=true`);
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.receiptId).toBe(RECEIPT);
    expect(calls[0]!.gpc).toBe(true);
    await get('');
    expect(calls[1]!).not.toHaveProperty('receiptId');
  });

  test('not a uuid: 422 on receipt_id and the reads untouched', async () => {
    const { calls, get } = setupAdmin();
    const response = await get('?receipt_id=not-a-receipt');
    expect(response.status).toBe(422);
    const problem = (await response.json()) as { errors: { path: string }[] };
    expect(problem.errors.map((error) => error.path)).toContain('receipt_id');
    expect(calls).toEqual([]);
  });
});
