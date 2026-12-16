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
  type RateLimits,
} from '../../platform/rate-limit';
import type { SiteConfig } from '../platform-config';
import {
  createFormTokens,
  mountFormTokenRoute,
  publicFormPipeline,
  type FormTokens,
  type PublicFormDeps,
} from '.';

// The public form pipeline, rules 13 and 14 (MOD-14-API-05, P-0554; TRX-339), on a test route
// that runs it the way a website form route will (plan §9: honeypot filled, submit faster than the
// minimum time, missing origin, replayed Idempotency-Key, maintenance with and without
// exempt_forms, the eleventh post in an hour).

const KEY = Buffer.alloc(32, 7).toString('base64');
const SITE = 'https://1minitman.test';
const T0 = 1_797_000_000_000;

const siteConfig = (maintenance: boolean): SiteConfig => ({
  read: () => Promise.reject(new Error('not read here')),
  formGate: (form) =>
    Promise.resolve(
      !maintenance || form === 'safety_report'
        ? { open: true }
        : { open: false, retryAfterSeconds: 120 },
    ),
});

const rateLimits = async (max = 10): Promise<RateLimits> => {
  const policies = createPolicyStore(
    staticPolicySource([
      {
        key: 'public.forms',
        scope: 'ip',
        maxRequests: max,
        windowSeconds: 3600,
        lockoutSeconds: null,
        algorithm: 'sliding_window',
        isActive: true,
      },
    ]),
  );
  await policies.reload();
  return { policies, limiter: createMemoryRateLimiter() };
};

const setup = async (
  options: { maintenance?: boolean; tokens?: FormTokens | null; max?: number } = {},
) => {
  let now = T0;
  const seen: unknown[] = [];
  const deps: PublicFormDeps = {
    siteConfig: siteConfig(options.maintenance ?? false),
    rateLimits: await rateLimits(options.max),
    idempotency: createMemoryIdempotencyStore(),
    allowedOrigins: [SITE],
    tokens: options.tokens === undefined ? createFormTokens(KEY) : options.tokens,
    timings: () => Promise.resolve({ minSubmitSeconds: 3, tokenTtlSeconds: 3600 }),
    now: () => now,
  };
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const site = createRouter().basePath('/public/v1') as Router;
  mountFormTokenRoute(site, deps);
  for (const form of ['contact', 'safety_report']) {
    site.use(
      `/test/${form}`,
      ...publicFormPipeline(deps, form, { decoy: () => ({ reference: 'W-1000' }) }),
    );
    site.post(`/test/${form}`, async (c) => {
      seen.push(await c.req.json());
      return c.json({ reference: 'W-42' }, 202);
    });
  }
  app.route('/', site);
  const token = async (form = 'contact') => {
    const res = await app.request(`/public/v1/forms/${form}/token`);
    return ((await res.json()) as { token: string }).token;
  };
  const post = (form: string, body: unknown, headers: Record<string, string | undefined> = {}) => {
    const all: Record<string, string> = {};
    for (const [k, v] of Object.entries({
      'Content-Type': 'application/json',
      Origin: SITE,
      'Idempotency-Key': crypto.randomUUID(),
      'cf-connecting-ip': '9.9.9.9',
      ...headers,
    })) {
      if (v !== undefined) all[k] = v;
    }
    return app.request(`/public/v1/test/${form}`, {
      method: 'POST',
      headers: all,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  };
  return {
    app,
    seen,
    token,
    post,
    later: (ms: number) => {
      now += ms;
    },
  };
};

const problem = async (res: Response) => ({
  status: res.status,
  ...((await res.json()) as Record<string, unknown>),
});

describe('the public form pipeline', () => {
  test('a good form: accepted after the minimum time, with HTML stripped and the token kept', async () => {
    const { token, post, later, seen } = await setup();
    const form_token = await token();
    later(3_000);
    const res = await post('contact', {
      form_token,
      honeypot: '',
      message: '<b>Hello</b> <img src=x onerror=alert(1)>there',
      nested: { name: '<i>Ada</i>' },
    });
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(seen).toEqual([
      { form_token, honeypot: '', message: 'Hello there', nested: { name: 'Ada' } },
    ]);
  });

  test('rule 14: maintenance answers 503 with Retry-After, except an exempt form', async () => {
    const { app, post, seen } = await setup({ maintenance: true });
    const paused = await post('contact', { form_token: 'x' });
    expect(paused.status).toBe(503);
    expect(paused.headers.get('retry-after')).toBe('120');
    expect((await paused.json()) as object).toMatchObject({ reason: 'maintenance' });
    expect((await app.request('/public/v1/forms/contact/token')).status).toBe(503);
    const tokenRes = await app.request('/public/v1/forms/safety_report/token');
    expect(tokenRes.status).toBe(200);
    const { token } = (await tokenRes.json()) as { token: string };
    const safety = await post('safety_report', { form_token: token }, {});
    // Open in maintenance: it gets past the gate (and here stops at the minimum time).
    expect(safety.status).toBe(409);
    expect(seen).toEqual([]);
  });

  test('wrong content type 415, a missing or foreign origin 403', async () => {
    const { post } = await setup();
    expect((await post('contact', {}, { 'Content-Type': 'text/plain' })).status).toBe(415);
    // The media type must be exactly application/json; a parameter after `;` is allowed.
    expect((await post('contact', {}, { 'Content-Type': 'application/jsonx' })).status).toBe(415);
    expect(
      (await post('contact', {}, { 'Content-Type': 'application/json-patch+json' })).status,
    ).toBe(415);
    expect(
      (await post('contact', {}, { 'Content-Type': 'Application/JSON; charset=utf-8' })).status,
    ).toBe(422);
    expect((await post('contact', {}, { 'Content-Type': undefined })).status).toBe(415);
    expect((await post('contact', {}, { Origin: undefined })).status).toBe(403);
    const foreign = await post('contact', {}, { Origin: 'https://evil.test' });
    expect(await problem(foreign)).toMatchObject({ status: 403, reason: 'csrf_failed' });
  });

  test('Idempotency-Key is required, and a replay answers the first result once', async () => {
    const { token, post, later, seen } = await setup();
    expect(
      await problem(await post('contact', { form_token: 'x' }, { 'Idempotency-Key': undefined })),
    ).toMatchObject({ reason: 'idempotency_key_required' });
    const form_token = await token();
    later(5_000);
    const key = { 'Idempotency-Key': crypto.randomUUID() };
    const first = await post('contact', { form_token, message: 'hi' }, key);
    const again = await post('contact', { form_token, message: 'hi' }, key);
    expect([first.status, again.status]).toEqual([202, 202]);
    expect(await again.json()).toEqual(await first.json());
    expect(seen).toHaveLength(1);
  });

  test('a filled honeypot looks accepted and reaches nothing', async () => {
    const { post, seen } = await setup();
    const res = await post('contact', { honeypot: 'http://spam.test', message: 'buy' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ reference: 'W-1000' });
    expect(seen).toEqual([]);
  });

  test('the token: missing 422, forged or for another form 404, too old 410', async () => {
    const { token, post, later, seen } = await setup();
    expect(await problem(await post('contact', { message: 'x' }))).toMatchObject({
      status: 422,
      reason: 'validation',
    });
    expect((await post('contact', { form_token: 'forged.token.value' })).status).toBe(404);
    const safety = await token('safety_report');
    later(5_000);
    expect((await post('contact', { form_token: safety })).status).toBe(404);
    const old = await token();
    later(3_600_001);
    expect(await problem(await post('contact', { form_token: old }))).toMatchObject({
      status: 410,
      reason: 'expired',
    });
    expect(seen).toEqual([]);
  });

  test('sent sooner than the minimum time: 409 cooldown with until', async () => {
    const { token, post, later, seen } = await setup();
    const form_token = await token();
    later(1_000);
    const res = await post('contact', { form_token });
    expect(res.status).toBe(409);
    expect(res.headers.get('retry-after')).toBe('2');
    expect(await res.json()).toMatchObject({
      reason: 'cooldown',
      until: new Date(T0 + 3_000).toISOString(),
    });
    expect(seen).toEqual([]);
  });

  test('not JSON, or not an object: 400', async () => {
    const { post } = await setup();
    expect((await post('contact', '{nope')).status).toBe(400);
    expect((await post('contact', '[1]')).status).toBe(400);
  });

  test('public.forms: the eleventh post in an hour from one caller is refused', async () => {
    const { post } = await setup();
    const codes: number[] = [];
    for (let i = 0; i < 11; i += 1) codes.push((await post('contact', {})).status);
    expect(codes.slice(0, 10).every((s) => s === 422)).toBe(true);
    expect(codes[10]).toBe(429);
    expect((await post('contact', {}, { 'cf-connecting-ip': '8.8.8.8' })).status).toBe(422);
  });

  test('without a signing key every form and the token route answer 503', async () => {
    const { app, post } = await setup({ tokens: null });
    expect((await app.request('/public/v1/forms/contact/token')).status).toBe(503);
    expect(await problem(await post('contact', { form_token: 'x' }))).toMatchObject({
      status: 503,
      reason: 'dependency_unavailable',
    });
  });

  test('the token route: a token, its expiry and earliest send time, not stored; unknown forms 422', async () => {
    const { app } = await setup();
    const res = await app.request('/public/v1/forms/contact/token');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({
      expires_at: new Date(T0 + 3_600_000).toISOString(),
      not_before: new Date(T0 + 3_000).toISOString(),
    });
    expect((await app.request('/public/v1/forms/newsletter-x/token')).status).toBe(422);
  });
});
