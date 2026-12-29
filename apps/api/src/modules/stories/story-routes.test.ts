import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../platform/errors';
import { errorHandler } from '../../platform/http/problem';
import { requestContext } from '../../platform/http/middleware';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimitPolicy,
} from '../../platform/rate-limit';
import { createFormTokens, mountFormTokenRoute, type PublicFormDeps } from '../public-forms';
import { mountStoryRoutes, STORY_PARTNER_MAIL_POLICY, type StoryStore } from '.';

// `POST /public/v1/stories/submissions` and `POST /public/v1/stories/confirm` (MOD-15-API-09 part
// b, P-0913; TRX-688) on the public pipelines; the store is a stub (the definers and the outbox
// are stories.integration.test.ts's and change-set-0261's).

const SITE = 'https://1minitman.test';
const T0 = 1_797_000_000_000;
const TOKEN = 'a'.repeat(43);

const setup = async (store?: StoryStore, seeded: RateLimitPolicy[] = []) => {
  let now = T0;
  const policies = createPolicyStore(staticPolicySource(seeded));
  await policies.reload();
  const forms: PublicFormDeps = {
    siteConfig: {
      read: () => Promise.reject(new Error('not read here')),
      formGate: () => Promise.resolve({ open: true }),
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
  mountStoryRoutes(site, { forms, ...(store ? { store } : {}) });
  app.route('/', site);
  const headers = {
    'Content-Type': 'application/json',
    Origin: SITE,
  };
  const formToken = async () => {
    const res = await app.request('/public/v1/forms/story_submission/token');
    const { token } = (await res.json()) as { token: string };
    now += 5_000;
    return token;
  };
  const share = async (body: Record<string, unknown>) =>
    app.request('/public/v1/stories/submissions', {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ form_token: await formToken(), ...body }),
    });
  const partner = async (body: Record<string, unknown>) =>
    app.request('/public/v1/stories/confirm', {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(body),
    });
  return { share, partner };
};

const body = (extra: Record<string, unknown> = {}) => ({
  partner1_name: 'Ada',
  partner1_email: 'Ada@Example.test',
  partner2_name: 'Obi',
  partner2_email: 'obi@example.test',
  city: 'Lagos',
  how_you_met: 'At a friend’s wedding.',
  consents: { text: true, photos: false, first_names: true, social: false },
  locale: 'en',
  ...extra,
});

const recording = (
  share: () => Promise<{ reference: string }>,
  partnerToken: () => Promise<'confirmed' | 'withdrawn'> = () => Promise.resolve('confirmed'),
) => {
  const calls: unknown[] = [];
  const store: StoryStore = {
    share: (input) => (calls.push(input), share()),
    partnerToken: (token, action) => (calls.push({ token, action }), partnerToken()),
  };
  return { store, calls };
};

describe('POST /public/v1/stories/submissions (P-0913)', () => {
  test('202 with the reference only, no-store; the store gets the fields and the truncated address', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'W-100001' }));
    const { share } = await setup(store);
    const res = await share(body());
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ reference: 'W-100001' });
    expect(calls).toEqual([
      {
        partner1Name: 'Ada',
        partner1Email: 'Ada@Example.test',
        partner2Name: 'Obi',
        partner2Email: 'obi@example.test',
        city: 'Lagos',
        howYouMet: 'At a friend’s wedding.',
        consents: { text: true, photos: false, firstNames: true, social: false },
        photoIds: [],
        locale: 'en',
        ipPrefix: null,
      },
    ]);
  });

  test('a filled honeypot answers a 202 shaped like the real one, a W-n reference, and reaches nothing', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'W-100001' }));
    const { share } = await setup(store);
    const res = await share(body({ honeypot: 'x' }));
    expect(res.status).toBe(202);
    const answer = (await res.json()) as { reference: string };
    expect(Object.keys(answer)).toEqual(['reference']);
    expect(answer.reference).toMatch(/^W-\d{6}$/);
    expect(calls).toEqual([]);
  });

  test('the text consent is required; one address for both, a long story or a missing name is 422; the store is never asked', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'W-1' }));
    const { share } = await setup(store);
    for (const bad of [
      body({ consents: { text: false, photos: false, first_names: true, social: false } }),
      body({ partner2_email: ' ADA@example.TEST ' }),
      body({ how_you_met: 'x'.repeat(2001) }),
      body({ partner2_name: undefined }),
      body({ partner1_name: 'x'.repeat(41) }),
    ]) {
      expect((await share(bad)).status).toBe(422);
    }
    expect(calls).toEqual([]);
  });

  test('P-1179: photos go to the store with the photos consent; without it, twice or more than 3 they are 422 and the store is never asked', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'W-100002' }));
    const { share } = await setup(store);
    const photo = (n: number) => `00000000-0000-7000-8000-00000000000${n}`;
    const withPhotos = { text: true, photos: true, first_names: true, social: false };
    const ok = await share(
      body({ consents: withPhotos, photo_ids: [photo(1), photo(2), photo(3)] }),
    );
    expect(ok.status).toBe(202);
    expect(calls).toEqual([
      expect.objectContaining({
        consents: { text: true, photos: true, firstNames: true, social: false },
        photoIds: [photo(1), photo(2), photo(3)],
      }),
    ]);
    // Never dropped silently: photos without the consent are refused (coordinator, 28 Dec 2026).
    const unticked = await share(body({ photo_ids: [photo(1)] }));
    expect(unticked.status).toBe(422);
    expect(await unticked.json()).toMatchObject({
      errors: [{ path: 'photo_ids', code: 'not_allowed' }],
    });
    for (const bad of [
      body({ consents: withPhotos, photo_ids: [photo(1), photo(1)] }),
      body({ consents: withPhotos, photo_ids: [photo(1), photo(2), photo(3), photo(4)] }),
      body({ consents: withPhotos, photo_ids: ['not-a-uuid'] }),
    ]) {
      expect((await share(bad)).status).toBe(422);
    }
    expect(calls).toHaveLength(1);
    // The consent alone, with no photo, is a share like any other.
    expect((await share(body({ consents: withPhotos, photo_ids: [] }))).status).toBe(202);
  });

  test('no store wired: 503 after the pipeline', async () => {
    const { share } = await setup();
    expect((await share(body())).status).toBe(503);
  });

  test('stories.partner_mail (P-1051): shares up to the limit reach the store; one over is 429 and mails nobody', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'W-100001' }));
    const { share } = await setup(store, [
      {
        key: STORY_PARTNER_MAIL_POLICY,
        scope: 'ip',
        maxRequests: 2,
        windowSeconds: 86400,
        lockoutSeconds: null,
        algorithm: 'sliding_window',
        isActive: true,
        failClosed: true,
      },
    ]);
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await share(body())).status);
    expect(statuses).toEqual([202, 202, 429]);
    expect(calls).toHaveLength(2);
  });
});

describe('POST /public/v1/stories/confirm (P-0913)', () => {
  test('200 with the outcome, no-store, for each action; no form token needed', async () => {
    for (const status of ['confirmed', 'withdrawn'] as const) {
      const action = status === 'confirmed' ? 'confirm' : 'withdraw';
      const { store, calls } = recording(
        () => Promise.resolve({ reference: 'W-1' }),
        () => Promise.resolve(status),
      );
      const { partner } = await setup(store);
      const res = await partner({ token: TOKEN, action });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ status });
      expect(calls).toEqual([{ token: TOKEN, action }]);
    }
  });

  test("the store's refusals are the route's: 404 token_invalid, 410 token_expired", async () => {
    for (const [code, detail, status] of [
      ['not_found', 'token_invalid', 404],
      ['expired', 'token_expired', 410],
    ] as const) {
      const { store } = recording(
        () => Promise.resolve({ reference: 'W-1' }),
        () => Promise.reject(new ProblemError(code, { detail })),
      );
      const { partner } = await setup(store);
      const res = await partner({ token: TOKEN, action: 'confirm' });
      expect(res.status).toBe(status);
      expect(((await res.json()) as { detail?: string }).detail).toBe(detail);
    }
  });

  test('a malformed token or an unknown action is 422; the store is never asked', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'W-1' }));
    const { partner } = await setup(store);
    for (const bad of [
      { token: 'short', action: 'confirm' },
      { token: TOKEN, action: 'publish' },
      { token: TOKEN },
    ]) {
      expect((await partner(bad)).status).toBe(422);
    }
    expect(calls).toEqual([]);
  });

  test('P-1179: photos go to the store with the photos consent; without it, twice or more than 3 they are 422 and the store is never asked', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'W-100002' }));
    const { share } = await setup(store);
    const photo = (n: number) => `00000000-0000-7000-8000-00000000000${n}`;
    const withPhotos = { text: true, photos: true, first_names: true, social: false };
    const ok = await share(
      body({ consents: withPhotos, photo_ids: [photo(1), photo(2), photo(3)] }),
    );
    expect(ok.status).toBe(202);
    expect(calls).toEqual([
      expect.objectContaining({
        consents: { text: true, photos: true, firstNames: true, social: false },
        photoIds: [photo(1), photo(2), photo(3)],
      }),
    ]);
    // Never dropped silently: photos without the consent are refused (coordinator, 28 Dec 2026).
    const unticked = await share(body({ photo_ids: [photo(1)] }));
    expect(unticked.status).toBe(422);
    expect(await unticked.json()).toMatchObject({
      errors: [{ path: 'photo_ids', code: 'not_allowed' }],
    });
    for (const bad of [
      body({ consents: withPhotos, photo_ids: [photo(1), photo(1)] }),
      body({ consents: withPhotos, photo_ids: [photo(1), photo(2), photo(3), photo(4)] }),
      body({ consents: withPhotos, photo_ids: ['not-a-uuid'] }),
    ]) {
      expect((await share(bad)).status).toBe(422);
    }
    expect(calls).toHaveLength(1);
    // The consent alone, with no photo, is a share like any other.
    expect((await share(body({ consents: withPhotos, photo_ids: [] }))).status).toBe(202);
  });

  test('no store wired: 503 after the pipeline', async () => {
    const { partner } = await setup();
    expect((await partner({ token: TOKEN, action: 'withdraw' })).status).toBe(503);
  });
});
