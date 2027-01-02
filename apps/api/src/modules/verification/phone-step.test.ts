import { describe, expect, test, spyOn } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { createMemoryRateLimiter, type RateLimitPolicy } from '../../platform/rate-limit';
import { mountPhoneStepRoutes } from './http/phone-step-routes';
import { destinationHash } from '../member-identity';
import { createPhoneStep } from './application/phone-step';
import type { PendingPhone, PhoneStepStore, PhoneStepTx } from './application/phone-step-ports';
import { countryOfNumber, refusedPhoneType } from './domain/phone-step';
import { placeholderNumberLookup } from './infrastructure/number-lookup';
import {
  PENDING_PHONE_RETRY_AFTER_SECONDS,
  pendingPhoneKey,
  redisPendingPhones,
} from './infrastructure/pending-phones';

// MOD-06-API-03 (P-0413): the badge phone step without a database. Rules 5 and 6 on MOD-03's
// one-time codes; the PostgreSQL side is phone-step.integration.test.ts.

const MEMBER = '0190a000-0000-7000-8000-000000000413';
const OTHER = '0190a000-0000-7000-8000-000000000414';
const CHALLENGE = '0190a000-0000-7000-8000-0000000004d1';
const NOW = new Date('2026-12-12T10:00:00.000Z');
const E164 = '+2348031234567';
const APPLICATION = {
  id: '0190a000-0000-7000-8000-0000000004e1',
  status: 'draft',
  steps_done: ['phone'],
  current_step: 'consent',
  trigger_surface: 'like',
  fix_step: null,
  submitted_at: null,
  sla_due_at: null,
};

const problemOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a problem');
};

const memoryRedis = () => {
  const map = new Map<string, { value: string; seconds: number }>();
  return {
    map,
    set: (key: string, value: string, _mode: 'EX', seconds: number) => (
      map.set(key, { value, seconds }),
      Promise.resolve('OK')
    ),
    get: (key: string) => Promise.resolve(map.get(key)?.value ?? null),
    del: (key: string) => (map.delete(key), Promise.resolve(1)),
  };
};

interface Options {
  held?: boolean;
  country?: string | null;
  type?: 'mobile' | 'voip' | 'virtual' | 'unknown';
  noSender?: boolean;
  takenOnSave?: boolean;
  /** P-1049: `sms.allowed_countries` (default NG) and the caps' answers (default allowed). */
  allowed?: readonly string[];
  capped?: 'sms.country' | 'sms.global';
  /** The limiter cannot answer: `refuse` as a fail-closed policy would. */
  limiterDown?: boolean;
  wrongDestination?: boolean;
  challengeUser?: string;
  /**
   * P-1298: the real Redis store over a Redis whose chosen commands never answer (5 ms timeout),
   * in place of the in-memory one.
   */
  stall?: readonly ('set' | 'get' | 'del')[];
}

/** P-1298: a Redis for the pending store whose chosen commands never answer. */
const stalledPendingRedis = (stalled: readonly string[]) => {
  const map = new Map<string, string>();
  const answer = <T>(command: string, value: () => T): Promise<T> =>
    stalled.includes(command) ? new Promise(() => undefined) : Promise.resolve(value());
  return {
    map,
    redis: {
      set: (key: string, value: string) => answer('set', () => (map.set(key, value), 'OK')),
      get: (key: string) => answer('get', () => map.get(key) ?? null),
      del: (key: string) => answer('del', () => (map.delete(key) ? 1 : 0)),
    },
  };
};

/**
 * The start's per-member and per-address caps (P-1049) and the confirm's per-member cap (P-1446),
 * small enough to reach in a test.
 */
const LIMITS: RateLimitPolicy[] = [
  { key: 'verify_phone.account', scope: 'account', maxRequests: 2, windowSeconds: 86400 },
  { key: 'verify_phone.ip', scope: 'ip', maxRequests: 50, windowSeconds: 3600 },
  { key: 'verify_phone.confirm.account', scope: 'account', maxRequests: 2, windowSeconds: 3600 },
].map(
  (p) =>
    ({ ...p, lockoutSeconds: null, algorithm: 'fixed_window', isActive: true }) as RateLimitPolicy,
);

const harness = (options: Options = {}) => {
  const calls: string[] = [];
  const pendingMap = new Map<string, PendingPhone>();
  const stalled = options.stall ? stalledPendingRedis(options.stall) : null;
  const tx: PhoneStepTx = {
    tx: {} as never,
    locale: () => Promise.resolve('pcm'),
    numberHeldByAnother: () => Promise.resolve(options.held ?? false),
    countryOf: () => Promise.resolve(options.country === undefined ? 'NG' : options.country),
    saveVerified: (input) => {
      calls.push(`save ${input.e164} ${input.country} ${input.channel} ${input.type}`);
      return Promise.resolve(
        options.takenOnSave ? null : { verifiedAt: NOW.toISOString(), dialCode: '+234' },
      );
    },
    recordVerification: (id) => (calls.push(`record ${id}`), Promise.resolve()),
  };
  const store: PhoneStepStore = { inTransaction: (_member, run) => run(tx) };
  const step = createPhoneStep({
    otp: {
      issue: (input) => {
        calls.push(`issue ${input.purpose} ${input.channel} ${input.destination} ${input.userId}`);
        return Promise.resolve({
          challengeId: CHALLENGE,
          code: '123456',
          hint: '+234***67',
          expiresAt: new Date(NOW.getTime() + 600_000),
          resendAt: new Date(NOW.getTime() + 60_000),
        });
      },
      verifyChallenge: (input) => {
        calls.push(`verify ${input.purpose} ${input.channel} ${input.challengeId} ${input.code}`);
        if (input.code !== '123456')
          return Promise.reject(new ProblemError('code_wrong', { tries_left: 2 }));
        return Promise.resolve({
          id: CHALLENGE,
          userId: options.challengeUser ?? MEMBER,
          destinationHash: destinationHash(
            'sms',
            options.wrongDestination ? '+2348030000000' : E164,
          ),
        } as never);
      },
    },
    store,
    limit: (policy, subject) => {
      calls.push(`limit ${policy} ${subject}`);
      if (options.limiterDown)
        return Promise.resolve({ outcome: 'unavailable' as const, refuse: true });
      return Promise.resolve(
        options.capped === policy
          ? { outcome: 'limited' as const, retryAfterSeconds: 3600 }
          : { outcome: 'allowed' as const },
      );
    },
    allowedCountries: () => Promise.resolve(options.allowed ?? ['NG']),
    lookup: { lookup: () => Promise.resolve({ type: options.type ?? 'mobile', carrier: 'MTN' }) },
    pending: stalled
      ? redisPendingPhones(stalled.redis, 5)
      : {
          put: (id, pending, seconds) => (
            calls.push(`pending ${id} ${seconds}`),
            pendingMap.set(id, pending),
            Promise.resolve()
          ),
          get: (id) => Promise.resolve(pendingMap.get(id) ?? null),
          drop: (id) => (calls.push(`drop ${id}`), pendingMap.delete(id), Promise.resolve()),
        },
    onPendingDropError: (error) =>
      calls.push(`drop error ${(error as ProblemError).code ?? (error as Error).message}`),
    tracking: {
      ensureDraft: (_tx, member, context) => (
        calls.push(`draft ${member} ${JSON.stringify(context ?? null)}`),
        Promise.resolve({ id: 'app-1', created: false })
      ),
      markStepDone: (_tx, member, step) => (
        calls.push(`step ${member} ${step}`),
        Promise.resolve()
      ),
      readApplicationView: () => (calls.push('read'), Promise.resolve(APPLICATION)),
    },
    ...(options.noSender
      ? {}
      : {
          sender: {
            send: (input) => (
              calls.push(`send ${input.to} ${input.channel} ${input.purpose} ${input.locale}`),
              Promise.resolve()
            ),
          },
        }),
    now: () => NOW,
  });
  return { step, calls, pendingMap, stalled };
};

describe('domain', () => {
  test('VoIP and virtual numbers are refused (rule 5)', () => {
    expect(
      ['mobile', 'fixed', 'unknown', 'voip', 'virtual'].map((t) => refusedPhoneType(t as never)),
    ).toEqual([false, false, false, true, true]);
  });

  test('the country is the longest dial code the number starts with', () => {
    const countries = [
      { iso2: 'US', dialCode: '+1' },
      { iso2: 'JM', dialCode: '+1876' },
      { iso2: 'NG', dialCode: '+234' },
    ];
    expect(countryOfNumber('+18765551234', countries)).toBe('JM');
    expect(countryOfNumber('+12025551234', countries)).toBe('US');
    expect(countryOfNumber('+2348031234567', countries)).toBe('NG');
    expect(countryOfNumber('+447700900123', countries)).toBeNull();
  });
});

describe('start (B1)', () => {
  test('issues a phone_verify code, keeps the number for confirm, sends it in the member’s language', async () => {
    const { step, calls, pendingMap } = harness();
    const context = { trigger_surface: 'like' };
    expect(
      await step.start(MEMBER, { e164: E164, channel: 'whatsapp', badgeContext: context }),
    ).toEqual({ challenge_id: CHALLENGE, resend_at: '2026-12-12T10:01:00.000Z' });
    expect(calls).toEqual([
      `draft ${MEMBER} ${JSON.stringify(context)}`,
      'limit sms.country NG',
      'limit sms.global all',
      `issue phone_verify whatsapp ${E164} ${MEMBER}`,
      `pending ${CHALLENGE} 600`,
      `send ${E164} whatsapp phone_verify pcm`,
    ]);
    expect(pendingMap.get(CHALLENGE)).toEqual({
      memberId: MEMBER,
      e164: E164,
      channel: 'whatsapp',
      type: 'mobile',
      carrier: 'MTN',
    });
  });

  test('refusals come before any code: VoIP, an unknown country, a country not allowed (P-1049), a cap reached (P-1049)', async () => {
    for (const [options, code] of [
      [{ type: 'voip' }, 'validation'],
      [{ type: 'virtual' }, 'validation'],
      [{ country: null }, 'validation'],
      [{ allowed: ['GH'] }, 'validation'],
      [{ allowed: [] }, 'validation'],
      [{ capped: 'sms.country' }, 'rate_limited'],
      [{ capped: 'sms.global' }, 'rate_limited'],
      [{ limiterDown: true }, 'dependency_unavailable'],
    ] as const) {
      const { step, calls } = harness(options);
      const problem = await problemOf(step.start(MEMBER, { e164: E164, channel: 'sms' }));
      expect(problem.code).toBe(code);
      expect(calls.filter((call) => call.startsWith('issue') || call.startsWith('send'))).toEqual(
        [],
      );
    }
    const voip = await problemOf(
      harness({ type: 'voip' }).step.start(MEMBER, { e164: E164, channel: 'sms' }),
    );
    expect(voip.details.errors).toEqual([
      { path: 'e164', code: 'voip_blocked', message: 'VoIP and virtual numbers cannot be used.' },
    ]);
  });

  test('P-1049: a country not allowed is refused before anything is counted; the caps are counted per country and in total, before the code', async () => {
    const refused = harness({ allowed: ['GH'] });
    await problemOf(refused.step.start(MEMBER, { e164: E164, channel: 'sms' }));
    expect(refused.calls.filter((call) => call.startsWith('limit'))).toEqual([]);
    const { step, calls } = harness();
    await step.start(MEMBER, { e164: E164, channel: 'sms' });
    const order = calls.filter((call) => /^(limit|issue|send)/.test(call));
    expect(order.slice(0, 2)).toEqual(['limit sms.country NG', 'limit sms.global all']);
    expect(order[2]).toMatch(/^issue/);
  });

  test('P-1049 (M4): a number another account holds starts like any other; number_in_use comes only at confirm', async () => {
    const held = harness({ held: true, takenOnSave: true });
    const started = await held.step.start(MEMBER, { e164: E164, channel: 'sms' });
    const free = await harness().step.start(MEMBER, { e164: E164, channel: 'sms' });
    expect(Object.keys(started).sort()).toEqual(Object.keys(free).sort());
    expect(
      (
        await problemOf(
          held.step.confirm(MEMBER, { challengeId: started.challenge_id, code: '123456' }),
        )
      ).code,
    ).toBe('number_in_use');
  });

  test('with no sender both steps answer 503 before anything is looked up or sent (GAP-MOD03-36)', async () => {
    const { step, calls } = harness({ noSender: true });
    expect((await problemOf(step.start(MEMBER, { e164: E164, channel: 'sms' }))).code).toBe(
      'dependency_unavailable',
    );
    expect(
      (await problemOf(step.confirm(MEMBER, { challengeId: CHALLENGE, code: '123456' }))).code,
    ).toBe('dependency_unavailable');
    expect(calls).toEqual([]);
  });
});

describe('confirm (B2)', () => {
  const started = async (options: Options = {}) => {
    const h = harness(options);
    await h.step.start(MEMBER, { e164: E164, channel: 'sms' });
    h.calls.length = 0;
    return h;
  };

  test('verifies, saves the number, records the check and marks the phone step, in that order', async () => {
    const { step, calls, pendingMap } = await started();
    expect(await step.confirm(MEMBER, { challengeId: CHALLENGE, code: '123456' })).toEqual({
      application: APPLICATION,
    });
    expect(calls).toEqual([
      `verify phone_verify sms ${CHALLENGE} 123456`,
      `draft ${MEMBER} null`,
      `save ${E164} NG sms mobile`,
      'record app-1',
      `step ${MEMBER} phone`,
      'read',
      `drop ${CHALLENGE}`,
    ]);
    expect(pendingMap.size).toBe(0);
  });

  test('a wrong code passes MOD-03’s answer through and keeps the number for another try', async () => {
    const { step, pendingMap } = await started();
    const problem = await problemOf(
      step.confirm(MEMBER, { challengeId: CHALLENGE, code: '000000' }),
    );
    expect(problem.code).toBe('code_wrong');
    expect(problem.details.tries_left).toBe(2);
    expect(pendingMap.size).toBe(1);
  });

  test('another member’s challenge, an unknown one, or a challenge for another number is code_expired', async () => {
    const mine = await started();
    expect(
      (await problemOf(mine.step.confirm(OTHER, { challengeId: CHALLENGE, code: '123456' }))).code,
    ).toBe('code_expired');
    expect(
      (await problemOf(mine.step.confirm(MEMBER, { challengeId: OTHER, code: '123456' }))).code,
    ).toBe('code_expired');
    // Another member's guess never reaches the code check, so it counts no wrong try against it.
    expect(mine.calls.filter((call) => call.startsWith('verify'))).toEqual([]);
    const swapped = await started({ wrongDestination: true });
    expect(
      (await problemOf(swapped.step.confirm(MEMBER, { challengeId: CHALLENGE, code: '123456' })))
        .code,
    ).toBe('code_expired');
    const stranger = await started({ challengeUser: OTHER });
    expect(
      (await problemOf(stranger.step.confirm(MEMBER, { challengeId: CHALLENGE, code: '123456' })))
        .code,
    ).toBe('code_expired');
    expect([...swapped.calls, ...stranger.calls].filter((c) => c.startsWith('save'))).toEqual([]);
  });

  test('a number verified elsewhere while the code was out is number_in_use, and nothing is marked', async () => {
    const { step, calls } = await started({ takenOnSave: true });
    expect(
      (await problemOf(step.confirm(MEMBER, { challengeId: CHALLENGE, code: '123456' }))).code,
    ).toBe('number_in_use');
    expect(calls.some((call) => call.startsWith('step'))).toBe(false);
  });
});

// P-1298 (TRX-1072): the pending-number store under a stalled Redis. Verification fails closed:
// the start and the check are 503 with Retry-After, never a 500; a drop after the phone is
// verified only reports, and the confirm answers its 200 (the key lapses with the code).
describe('the pending-number store timing out (P-1298)', () => {
  test('start: a put that times out is 503 with Retry-After, and no code is sent', async () => {
    const h = harness({ stall: ['set'] });
    const error = await h.step.start(MEMBER, { e164: E164, channel: 'sms' }).then(
      () => null,
      (problem: unknown) => problem as ProblemError,
    );
    expect(error).toMatchObject({
      code: 'dependency_unavailable',
      details: { retry_after_seconds: PENDING_PHONE_RETRY_AFTER_SECONDS },
    });
    expect(h.calls.some((call) => call.startsWith('send '))).toBe(false);
  });

  test('confirm: a get that times out is 503 with Retry-After, before the code is checked or anything saved', async () => {
    const h = harness({ stall: ['get'] });
    await h.step.start(MEMBER, { e164: E164, channel: 'sms' });
    h.calls.length = 0;
    const error = await h.step.confirm(MEMBER, { challengeId: CHALLENGE, code: '123456' }).then(
      () => null,
      (problem: unknown) => problem as ProblemError,
    );
    expect(error).toMatchObject({
      code: 'dependency_unavailable',
      details: { retry_after_seconds: PENDING_PHONE_RETRY_AFTER_SECONDS },
    });
    expect(h.calls).toEqual([]);
  });

  test('confirm: a drop that times out after the phone is verified is reported, and the confirm answers', async () => {
    const h = harness({ stall: ['del'] });
    await h.step.start(MEMBER, { e164: E164, channel: 'sms' });
    h.calls.length = 0;
    expect(await h.step.confirm(MEMBER, { challengeId: CHALLENGE, code: '123456' })).toEqual({
      application: APPLICATION,
    });
    expect(h.calls).toContain(`save ${E164} NG sms mobile`);
    expect(h.calls.at(-1)).toBe('drop error dependency_unavailable');
  });

  test('positive control: with the store answering, start and confirm keep and remove the number', async () => {
    const h = harness({ stall: [] });
    await h.step.start(MEMBER, { e164: E164, channel: 'sms' });
    expect(h.stalled!.map.size).toBe(1);
    await h.step.confirm(MEMBER, { challengeId: CHALLENGE, code: '123456' });
    expect(h.stalled!.map.size).toBe(0);
    expect(h.calls.some((call) => call.startsWith('drop error'))).toBe(false);
  });
});

describe('adapters', () => {
  test('the lookup placeholder accepts as unknown, and refuses in production (GAP-MOD06-14)', async () => {
    expect(await placeholderNumberLookup('staging').lookup(E164)).toEqual({
      type: 'unknown',
      carrier: null,
    });
    const refused = await problemOf(placeholderNumberLookup('production').lookup(E164));
    expect(refused.code).toBe('dependency_unavailable');
  });

  test('pending numbers live under badge:phone:{challenge} for the code’s lifetime; junk reads as none', async () => {
    const redis = memoryRedis();
    const pending = redisPendingPhones(redis);
    const value: PendingPhone = {
      memberId: MEMBER,
      e164: E164,
      channel: 'voice',
      type: 'unknown',
      carrier: null,
    };
    await pending.put(CHALLENGE, value, 600);
    expect(redis.map.get(pendingPhoneKey(CHALLENGE))?.seconds).toBe(600);
    expect(await pending.get(CHALLENGE)).toEqual(value);
    redis.map.set(pendingPhoneKey('junk'), { value: '{"memberId":1}', seconds: 1 });
    redis.map.set(pendingPhoneKey('bad'), { value: 'not json', seconds: 1 });
    expect(await pending.get('junk')).toBeNull();
    expect(await pending.get('bad')).toBeNull();
    await pending.drop(CHALLENGE);
    expect(await pending.get(CHALLENGE)).toBeNull();
  });

  test('P-1298: a Redis that does not answer is 503 dependency_unavailable with Retry-After, for each command', async () => {
    const pending = redisPendingPhones(
      {
        set: () => new Promise(() => undefined),
        get: () => new Promise(() => undefined),
        del: () => new Promise(() => undefined),
      },
      5,
    );
    for (const work of [
      pending.put(
        CHALLENGE,
        { memberId: MEMBER, e164: E164, channel: 'sms', type: 'mobile', carrier: null },
        60,
      ),
      pending.get(CHALLENGE),
      pending.drop(CHALLENGE),
    ]) {
      const error = await work.then(
        () => null,
        (problem: unknown) => problem,
      );
      expect(error).toBeInstanceOf(ProblemError);
      expect(error).toMatchObject({
        code: 'dependency_unavailable',
        details: { retry_after_seconds: PENDING_PHONE_RETRY_AFTER_SECONDS },
      });
    }
    // A Redis error is the same 503.
    const failing = redisPendingPhones({
      set: () => Promise.reject(new Error('READONLY')),
      get: () => Promise.reject(new Error('READONLY')),
      del: () => Promise.reject(new Error('READONLY')),
    });
    await expect(failing.get(CHALLENGE)).rejects.toMatchObject({ code: 'dependency_unavailable' });
  });
});

describe('routes', () => {
  const ports: MemberAuthPorts = {
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === 'good' ? { memberId: MEMBER, sessionId: CHALLENGE, clientKind: 'app' } : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(false) },
    accountStatus: { statusOf: () => Promise.resolve('active') },
  };
  const appWith = (
    phone?: ReturnType<typeof harness>['step'],
    logger = createLogger('error'),
    limits: RateLimitPolicy[] = LIMITS,
  ) => {
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountPhoneStepRoutes(v1, {
      guards: createMemberGuards(ports),
      rateLimits: {
        policies: {
          get: (key: string) => limits.find((policy) => policy.key === key),
          reload: () => Promise.resolve(),
          loaded: true,
        },
        limiter: createMemoryRateLimiter(),
      },
      ...(phone ? { phone } : {}),
    });
    app.route('/', v1);
    return app;
  };
  const post = (
    app: ReturnType<typeof appWith>,
    path: string,
    body: unknown,
    token = 'good',
    ip = '198.51.100.1',
  ) =>
    app.request(`/v1/verification/phone/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'cf-connecting-ip': ip,
      },
      body: JSON.stringify(body),
    });

  test('P-1298: a store that does not answer is 503 with the Retry-After header, never a 500', async () => {
    const app = appWith(harness({ stall: ['set'] }).step);
    const res = await post(app, 'start', { e164: E164, channel: 'sms' });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(PENDING_PHONE_RETRY_AFTER_SECONDS));
    expect(await res.json()).toMatchObject({
      reason: 'dependency_unavailable',
      retry_after_seconds: PENDING_PHONE_RETRY_AFTER_SECONDS,
    });
  });

  test('start then confirm answer 200 with the challenge, then the application', async () => {
    const app = appWith(harness().step);
    const started = await post(app, 'start', {
      e164: E164,
      channel: 'sms',
      badge_context: { trigger_surface: 'like' },
    });
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({
      challenge_id: CHALLENGE,
      resend_at: '2026-12-12T10:01:00.000Z',
    });
    const confirmed = await post(app, 'confirm', { challenge_id: CHALLENGE, code: '123456' });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ application: APPLICATION });
  });

  test('P-1049: the start is capped per member (verify_phone.account) before the step runs', async () => {
    const { step, calls } = harness();
    const app = appWith(step);
    const body = { e164: E164, channel: 'sms' };
    expect((await post(app, 'start', body)).status).toBe(200);
    expect((await post(app, 'start', body)).status).toBe(200);
    const third = await post(app, 'start', body);
    expect(third.status).toBe(429);
    expect(calls.filter((call) => call.startsWith('issue'))).toHaveLength(2);
  });

  test('P-1049: the start is capped per address (verify_phone.ip); another address goes on', async () => {
    const { step, calls } = harness();
    const limits = LIMITS.map((p) =>
      p.key === 'verify_phone.ip' ? { ...p, maxRequests: 2 } : { ...p, maxRequests: 100 },
    );
    const app = appWith(step, createLogger('error'), limits);
    const body = { e164: E164, channel: 'sms' };
    expect((await post(app, 'start', body)).status).toBe(200);
    expect((await post(app, 'start', body)).status).toBe(200);
    expect((await post(app, 'start', body)).status).toBe(429);
    expect((await post(app, 'start', body, 'good', '198.51.100.2')).status).toBe(200);
    expect(calls.filter((call) => call.startsWith('issue'))).toHaveLength(3);
  });

  test('P-1446: the confirm is capped per member (verify_phone.confirm.account) before any code is checked', async () => {
    const { step, calls } = harness();
    const app = appWith(step);
    expect((await post(app, 'start', { e164: E164, channel: 'sms' })).status).toBe(200);
    // Wrong codes, so the number stays pending and each confirm reaches the check.
    const body = { challenge_id: CHALLENGE, code: '000000' };
    expect((await post(app, 'confirm', body)).status).toBe(422);
    expect((await post(app, 'confirm', body)).status).toBe(422);
    const third = await post(app, 'confirm', body);
    expect(third.status).toBe(429);
    expect(calls.filter((call) => call.startsWith('verify'))).toHaveLength(2);
  });

  test('MOD-06 rule 24: a log scan at debug level over the phone step finds no code', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(
        args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
      );
    };
    const out = spyOn(console, 'log').mockImplementation(capture);
    const err = spyOn(console, 'error').mockImplementation(capture);
    try {
      const app = appWith(harness().step, createLogger('debug'));
      await post(app, 'start', { e164: E164, channel: 'sms' });
      // A wrong code (the error path) and the right one.
      await post(app, 'confirm', { challenge_id: CHALLENGE, code: '000000' });
      await post(app, 'confirm', { challenge_id: CHALLENGE, code: '123456' });
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => line.includes('123456') || line.includes('000000'))).toEqual([]);
  });

  test('unwired, both answer 503; without a token, 401; a bad body, 422', async () => {
    const app = appWith();
    expect((await post(app, 'start', { e164: E164, channel: 'sms' })).status).toBe(503);
    expect((await post(app, 'confirm', { challenge_id: CHALLENGE, code: '123456' })).status).toBe(
      503,
    );
    const wired = appWith(harness().step);
    expect((await post(wired, 'start', { e164: E164, channel: 'sms' }, 'bad')).status).toBe(401);
    expect((await post(wired, 'start', { e164: '0803', channel: 'sms' })).status).toBe(422);
    expect((await post(wired, 'confirm', { challenge_id: CHALLENGE, code: 'abc' })).status).toBe(
      422,
    );
  });
});
