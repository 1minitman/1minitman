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
import { mountNewsletterRoutes, type NewsletterStore } from '.';

// The newsletter routes (MOD-11-API-07, P-0559; TRX-344) on the public form pipeline: the sign-up
// runs the whole pipeline, the token routes steps 1 to 5; every answer is the store's.

const SITE = 'https://1minitman.test';
const TOKEN = 'a'.repeat(43);
const T0 = 1_797_000_000_000;

const recording = () => {
  const calls: unknown[][] = [];
  const state = {
    status: 'confirmed' as const,
    topics: ['circle' as const],
    locale: 'en' as const,
  };
  const store: NewsletterStore = {
    signup: (...args) => (calls.push(['signup', ...args]), Promise.resolve()),
    confirm: (...args) => (
      calls.push(['confirm', ...args]),
      Promise.resolve({ ...state, manage_token: TOKEN })
    ),
    preferences: (...args) => (calls.push(['preferences', ...args]), Promise.resolve(state)),
    unsubscribe: (...args) => (
      calls.push(['unsubscribe', ...args]),
      Promise.resolve({ ...state, status: 'unsubscribed' })
    ),
  };
  return { store, calls };
};

const setup = async (options: { store?: NewsletterStore; maintenance?: boolean } = {}) => {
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
  mountNewsletterRoutes(site, { forms, ...(options.store ? { store: options.store } : {}) });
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
    const res = await app.request('/public/v1/forms/newsletter/token');
    const { token } = (await res.json()) as { token: string };
    now += 5_000;
    return token;
  };
  return { post, formToken };
};

const signupBody = (form_token: string, extra: Record<string, unknown> = {}) => ({
  form_token,
  email: 'ada@example.test',
  topics: ['product_news'],
  locale: 'en',
  age_confirmed: true,
  consent_text_version: 'v1',
  source_page: '<b>/news</b>',
  ...extra,
});

describe('newsletter routes', () => {
  test('sign-up: 202 with the same body, the store given the stripped fields', async () => {
    const { store, calls } = recording();
    const { post, formToken } = await setup({ store });
    const res = await post(
      '/newsletter',
      signupBody(await formToken(), { campaign_code: 'spring' }),
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'submitted' });
    expect(calls).toEqual([
      [
        'signup',
        {
          email: 'ada@example.test',
          topics: ['product_news'],
          locale: 'en',
          consentTextVersion: 'v1',
          sourcePage: '/news',
          campaignCode: 'spring',
          src: undefined,
        },
      ],
    ]);
  });

  test('a filled honeypot answers the very same body and reaches nothing', async () => {
    const { store, calls } = recording();
    const { post, formToken } = await setup({ store });
    const res = await post('/newsletter', signupBody(await formToken(), { honeypot: 'x' }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'submitted' });
    expect(calls).toEqual([]);
  });

  test('sign-up refuses a malformed address, a missing age tick or an unknown topic (422)', async () => {
    const { store, calls } = recording();
    const { post, formToken } = await setup({ store });
    for (const extra of [
      { email: 'not an address' },
      { email: 'two@@example.test' },
      { email: 'a@b' },
      { age_confirmed: false },
      { topics: ['gossip'] },
      { topics: ['circle', 'circle'] },
      { topics: [] },
    ]) {
      expect((await post('/newsletter', signupBody(await formToken(), extra))).status).toBe(422);
    }
    expect(calls).toEqual([]);
  });

  test('confirm, preferences and unsubscribe: the store answers, by token', async () => {
    const { store, calls } = recording();
    const { post } = await setup({ store });
    const confirmed = await post('/newsletter/confirm', { token: TOKEN });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ manage_token: TOKEN });
    expect(confirmed.headers.get('cache-control')).toBe('no-store');
    expect((await post('/newsletter/preferences', { token: TOKEN, locale: 'pcm' })).status).toBe(
      200,
    );
    expect((await post('/newsletter/unsubscribe', { token: TOKEN })).status).toBe(200);
    expect(calls).toEqual([
      ['confirm', TOKEN],
      ['preferences', TOKEN, { topics: undefined, locale: 'pcm', consentTextVersion: undefined }],
      ['unsubscribe', TOKEN],
    ]);
    expect((await post('/newsletter/confirm', { token: 'short' })).status).toBe(422);
  });

  test('the token routes need the site origin, JSON and Idempotency-Key', async () => {
    const { store, calls } = recording();
    const { post } = await setup({ store });
    expect(
      (await post('/newsletter/unsubscribe', { token: TOKEN }, { Origin: undefined })).status,
    ).toBe(403);
    expect(
      (await post('/newsletter/unsubscribe', { token: TOKEN }, { 'Content-Type': 'text/plain' }))
        .status,
    ).toBe(415);
    expect(
      (await post('/newsletter/unsubscribe', { token: TOKEN }, { 'Idempotency-Key': undefined }))
        .status,
    ).toBe(400);
    expect(calls).toEqual([]);
  });

  test('in maintenance every newsletter route answers 503; without a store, 503 too', async () => {
    const paused = await setup({ store: recording().store, maintenance: true });
    for (const path of ['/newsletter', '/newsletter/confirm', '/newsletter/unsubscribe']) {
      expect((await paused.post(path, { token: TOKEN })).status).toBe(503);
    }
    const bare = await setup();
    expect((await bare.post('/newsletter/confirm', { token: TOKEN })).status).toBe(503);
    expect((await bare.post('/newsletter', signupBody(await bare.formToken()))).status).toBe(503);
  });
});
