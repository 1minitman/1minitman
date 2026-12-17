import { describe, expect, test } from 'bun:test';
import { errorHandler } from '../../platform/http/problem';
import { requestContext } from '../../platform/http/middleware';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { createFormTokens, mountFormTokenRoute, type PublicFormDeps } from '../public-forms';
import { mountWaitlistRoutes, type WaitlistStore } from '.';

// The waitlist routes (MOD-15-API-08, P-0620; TRX-427; rule 18) on the public form pipeline: the
// join runs the whole pipeline, the confirmation steps 1 to 5; the store is a stub (the functions
// and the outbox are waitlist.integration.test.ts's and change-set-0200's).

const SITE = 'https://1minitman.test';
const TOKEN = 'a'.repeat(43);
const T0 = 1_797_000_000_000;

const recording = (outcome: 'submitted' | 'city_live' = 'submitted') => {
  const calls: unknown[][] = [];
  const store: WaitlistStore = {
    join: (...args) => (calls.push(['join', ...args]), Promise.resolve(outcome)),
    confirm: (...args) => (calls.push(['confirm', ...args]), Promise.resolve()),
  };
  return { store, calls };
};
const setup = async (options: { store?: WaitlistStore; maintenance?: boolean } = {}) => {
  let now = T0;
  const policies = createPolicyStore(staticPolicySource([]));
  await policies.reload();
  const forms: PublicFormDeps = {
    siteConfig: {
      read: () => Promise.reject(new Error('not read here')),
      formGate: () =>
        Promise.resolve(
          options.maintenance ? { open: false, retryAfterSeconds: 60 } : { open: true },
        ),
    },
    rateLimits: { policies, limiter: createMemoryRateLimiter() },
    idempotency: createMemoryIdempotencyStore(),
    allowedOrigins: [SITE],
    tokens: createFormTokens(Buffer.alloc(32, 3).toString('base64')),
    timings: () => Promise.resolve({ minSubmitSeconds: 3, tokenTtlSeconds: 3600 }),
    now: () => now,
  };
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const site = createRouter().basePath('/public/v1') as Router;
  mountFormTokenRoute(site, forms);
  mountWaitlistRoutes(site, { forms, ...(options.store ? { store: options.store } : {}) });
  app.route('/', site);
  const post = (path: string, body: unknown, headers: Record<string, string | undefined> = {}) => {
    const all: Record<string, string> = {};
    for (const [k, v] of Object.entries({
      'Content-Type': 'application/json',
      Origin: SITE,
      'Idempotency-Key': crypto.randomUUID(),
      ...headers,
    })) {
      if (v !== undefined) all[k] = v;
    }
    return app.request(`/public/v1${path}`, {
      method: 'POST',
      headers: all,
      body: JSON.stringify(body),
    });
  };
  const formToken = async () => {
    const res = await app.request('/public/v1/forms/waitlist/token');
    const { token } = (await res.json()) as { token: string };
    now += 5_000;
    return token;
  };
  return { post, formToken };
};

const joinBody = (form_token: string, extra: Record<string, unknown> = {}) => ({
  form_token,
  email: 'ada@example.test',
  city_id: 7,
  country: 'NG',
  locale: 'en',
  age_confirmed: true,
  consent_text_version: 'v1',
  source_page: '/waitlist',
  ...extra,
});

describe('waitlist routes', () => {
  test('join: 202 submitted, the store given the fields (e-mail, no IP, no position)', async () => {
    const { store, calls } = recording();
    const { post, formToken } = await setup({ store });
    const res = await post('/waitlist', joinBody(await formToken(), { campaign_code: 'launch' }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'submitted' });
    expect(calls).toEqual([
      [
        'join',
        {
          email: 'ada@example.test',
          cityId: 7,
          cityText: undefined,
          country: 'NG',
          locale: 'en',
          consentTextVersion: 'v1',
          marketingOptIn: false,
          sourcePage: '/waitlist',
          campaignCode: 'launch',
          refCode: undefined,
          src: undefined,
        },
      ],
    ]);
  });

  test('a live city answers city_live (rule 18)', async () => {
    const { store } = recording('city_live');
    const { post, formToken } = await setup({ store });
    const res = await post('/waitlist', joinBody(await formToken()));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'city_live' });
  });

  test('a filled honeypot answers the very same body and reaches nothing', async () => {
    const { store, calls } = recording();
    const { post, formToken } = await setup({ store });
    const res = await post('/waitlist', joinBody(await formToken(), { honeypot: 'x' }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'submitted' });
    expect(calls).toEqual([]);
  });

  test('422 and the store untouched: the 18+ tick missing, a phone join (GAP-MOD15-23), both or neither city, an address that is none', async () => {
    const { store, calls } = recording();
    const { post, formToken } = await setup({ store });
    for (const extra of [
      { age_confirmed: false },
      { channel: 'sms' },
      { city_text: 'Lagos' },
      { city_id: undefined },
      { email: 'not-an-address' },
    ]) {
      const res = await post('/waitlist', joinBody(await formToken(), extra));
      expect({ extra, status: res.status }).toEqual({ extra, status: 422 });
    }
    expect(calls).toEqual([]);
  });

  test('confirm: 200 received for any token; the store is given it', async () => {
    const { store, calls } = recording();
    const { post } = await setup({ store });
    const res = await post('/waitlist/confirm', { token: TOKEN });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'received' });
    expect(calls).toEqual([['confirm', TOKEN]]);
  });

  test('without a store: 503 after the pipeline', async () => {
    const { post, formToken } = await setup();
    expect((await post('/waitlist', joinBody(await formToken()))).status).toBe(503);
    expect((await post('/waitlist/confirm', { token: TOKEN })).status).toBe(503);
  });
});
