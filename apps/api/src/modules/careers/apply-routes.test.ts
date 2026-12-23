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
} from '../../platform/rate-limit';
import { createFormTokens, mountFormTokenRoute, type PublicFormDeps } from '../public-forms';
import { mountCareerApplyRoutes, type ApplyStore } from '.';

// `POST /public/v1/careers/{id}/apply` (MOD-15-API-09 part a, P-0859; TRX-633) on the public form
// pipeline (`careers_apply`); the store is a stub (the definer and the outbox are
// careers.integration.test.ts's and change-set-0260's).

const SITE = 'https://1minitman.test';
const T0 = 1_797_000_000_000;
const JOB = '0190a000-0000-7000-8000-0000000000a1';
const CV = '0190a000-0000-7000-8000-0000000000c1';

const setup = async (store?: ApplyStore) => {
  let now = T0;
  const policies = createPolicyStore(staticPolicySource([]));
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
  mountCareerApplyRoutes(site, { forms, ...(store ? { store } : {}) });
  app.route('/', site);
  const formToken = async () => {
    const res = await app.request('/public/v1/forms/careers_apply/token');
    const { token } = (await res.json()) as { token: string };
    now += 5_000;
    return token;
  };
  const apply = async (body: Record<string, unknown>) =>
    app.request(`/public/v1/careers/${JOB}/apply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: SITE,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ form_token: await formToken(), ...body }),
    });
  return { apply };
};

const body = (extra: Record<string, unknown> = {}) => ({
  full_name: 'Ada Obi',
  email: 'Ada@Example.test',
  cv_upload_id: CV,
  consent_privacy: true,
  consent_future_roles: false,
  locale: 'en',
  ...extra,
});

const recording = (answer: () => Promise<{ reference: string }>) => {
  const calls: unknown[] = [];
  const store: ApplyStore = {
    apply: (input) => (calls.push(input), answer()),
  };
  return { store, calls };
};

describe('POST /public/v1/careers/{id}/apply (P-0859)', () => {
  test('202 with the reference only, no-store; the store gets the fields', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'J-100001' }));
    const { apply } = await setup(store);
    const res = await apply(
      body({
        phone: '+2348012345678',
        current_location: 'Lagos',
        links: ['https://github.com/ada'],
        cover_note: 'Hello',
        right_to_work: 'yes',
        heard_from: 'A friend',
        consent_future_roles: true,
      }),
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ reference: 'J-100001' });
    expect(calls).toEqual([
      {
        jobId: JOB,
        fullName: 'Ada Obi',
        email: 'Ada@Example.test',
        cvUploadId: CV,
        consentFutureRoles: true,
        locale: 'en',
        phone: '+2348012345678',
        currentLocation: 'Lagos',
        links: ['https://github.com/ada'],
        coverNote: 'Hello',
        rightToWork: 'yes',
        heardFrom: 'A friend',
      },
    ]);
  });

  test('a filled honeypot answers a 202 shaped like the real one, a J-n reference, and reaches nothing', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'J-100001' }));
    const { apply } = await setup(store);
    const res = await apply(body({ honeypot: 'x' }));
    expect(res.status).toBe(202);
    const answer = (await res.json()) as { reference: string };
    expect(Object.keys(answer)).toEqual(['reference']);
    expect(answer.reference).toMatch(/^J-\d{6}$/);
    expect(calls).toEqual([]);
  });

  test('the privacy consent is required; an http link, a long note or no CV is 422; the store is never asked', async () => {
    const { store, calls } = recording(() => Promise.resolve({ reference: 'J-1' }));
    const { apply } = await setup(store);
    for (const bad of [
      body({ consent_privacy: false }),
      body({ links: ['http://example.test'] }),
      body({ cover_note: 'x'.repeat(2001) }),
      body({ cv_upload_id: undefined }),
      body({ right_to_work: 'maybe' }),
    ]) {
      expect((await apply(bad)).status).toBe(422);
    }
    expect(calls).toEqual([]);
  });

  test("the store's refusals are the route's: 410 job_closed, 409 duplicate_recent, 409 upload_not_clean", async () => {
    for (const [code, detail, status] of [
      ['expired', 'job_closed', 410],
      ['duplicate', 'duplicate_recent', 409],
      ['media_not_ready', 'upload_not_clean', 409],
    ] as const) {
      const { store } = recording(() => Promise.reject(new ProblemError(code, { detail })));
      const { apply } = await setup(store);
      const res = await apply(body());
      expect(res.status).toBe(status);
      expect(((await res.json()) as { detail?: string }).detail).toBe(detail);
    }
  });

  test('no store wired: 503 after the pipeline', async () => {
    const { apply } = await setup();
    expect((await apply(body())).status).toBe(503);
  });
});
