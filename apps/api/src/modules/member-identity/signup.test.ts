import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger, type Logger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimitCheck,
  type RateLimitPolicy,
  type RateLimits,
} from '../../platform/rate-limit';
import {
  createAbuseRuleEvaluator,
  type AbuseHitRecorder,
  type AbuseRuleEvaluator,
  type AbuseRuleSource,
} from './application/abuse-rules';
import type {
  CodeEmailSender,
  IntegrityVerifier,
  OtpChallenge,
  PolicyCounter,
} from './application/credential-ports';
import {
  createEmailSignup,
  SIGNUP_DEVICE_POLICY,
  type EmailSignup,
  type EmailSignupDeps,
  type SignupAccounts,
  type SignupOutcome,
} from './application/email-signup';
import type { OtpService } from './application/otp-service';
import {
  blocksInline,
  compileRule,
  isTextRule,
  matchRules,
  type AbuseRule,
} from './domain/abuse-rules';
import { fingerprintHash } from './domain/device';
import {
  DISPOSABLE_EMAIL_DOMAINS,
  emailDomain,
  integrityNonce,
  isDisposableEmail,
  isEmailShape,
  normaliseEmail,
} from './domain/email';
import { mountSignupRoutes, SIGNUP_IP_POLICY } from './http/signup-routes';
import type { WebSessionOptions } from './http/web-session';
import { localIntegrityVerifier } from './infrastructure/credential-adapters';
import { createEmailSignupModule, REGISTRATION_OPEN_FLAG } from './signup-module';

// MOD-03-API-03a, unit level: the e-mail rules, the abuse-rule evaluator, the two use cases with
// fakes for every port, and the two routes. The database side is in signup.integration.test.ts.

const DEVICE = 'install-0f3c9b1e-6a7d-4c11-9e2b-5d8a7c6b4e21';
const DEVICE_HASH = createHash('sha256').update(DEVICE).digest('hex');
const NEW_ADDRESS = 'new.person@example.test';
const MEMBER_ADDRESS = 'member@example.test';
const AT = new Date('2026-12-09T12:00:00.000Z');

const recordingLogger = () => {
  const lines: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) =>
    void lines.push({ level, message, fields });
  const logger: Logger = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => logger,
  };
  return { logger, lines };
};

const problemOf = async (promise: Promise<unknown>): Promise<ProblemError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a ProblemError');
};

describe('e-mail rules (rules 2 and 3)', () => {
  test('normalises by trimming and lower-casing', () => {
    expect(normaliseEmail('  Some.One@Example.TEST ')).toBe('some.one@example.test');
  });

  test('accepts usual addresses and refuses broken ones', () => {
    for (const ok of ['a@b.co', 'first.last+tag@mail.example.ng', "o'neil@example.com"]) {
      expect(isEmailShape(ok)).toBe(true);
    }
    for (const bad of [
      'plain',
      '@example.com',
      'a@',
      'a@b',
      'a@b.c',
      'a b@example.com',
      '.a@example.com',
      'a..b@example.com',
      'a@-b.com',
      `${'a'.repeat(65)}@example.com`,
    ]) {
      expect(isEmailShape(bad)).toBe(false);
    }
  });

  test('takes the domain after the last @', () => {
    expect(emailDomain('a@mail.example.com')).toBe('mail.example.com');
  });

  test('refuses floor-list domains and their sub-domains, not look-alikes', () => {
    expect(DISPOSABLE_EMAIL_DOMAINS.length).toBeGreaterThanOrEqual(25);
    expect(isDisposableEmail('x@mailinator.com')).toBe(true);
    expect(isDisposableEmail('x@eu.mailinator.com')).toBe(true);
    expect(isDisposableEmail('x@yopmail.fr')).toBe(true);
    expect(isDisposableEmail('x@notmailinator.com')).toBe(false);
    expect(isDisposableEmail('x@example.com')).toBe(false);
    expect(isDisposableEmail('x@com')).toBe(false);
  });

  test('the integrity nonce is SHA-256 of device id | normalised address (GAP-MOD03-51)', () => {
    const expected = createHash('sha256').update(`${DEVICE}|new.person@example.test`).digest('hex');
    expect(integrityNonce(DEVICE, ' New.Person@Example.test ')).toBe(expected);
    expect(integrityNonce(DEVICE, 'other@example.test')).not.toBe(expected);
  });
});

const rule = (overrides: Partial<AbuseRule>): AbuseRule => ({
  id: '01936f8e-0000-7000-8000-0000000000a1',
  key: 'test.rule',
  kind: 'keyword',
  pattern: 'admin|support',
  action: 'block_inline',
  ...overrides,
});

describe('abuse rules (ruling R9)', () => {
  test('keyword terms match whole, without regard to case', () => {
    const rules = [rule({})];
    expect(matchRules(rules, 'Admin')).toHaveLength(1);
    expect(matchRules(rules, 'the.support.team')).toHaveLength(1);
    expect(matchRules(rules, 'badminton')).toHaveLength(0);
    expect(matchRules(rules, 'supporter')).toHaveLength(0);
    // The left boundary too: a term inside a longer word, or after a digit, is not a match.
    expect(matchRules(rules, 'sysadmin')).toHaveLength(0);
    expect(matchRules(rules, '1admin')).toHaveLength(0);
    expect(matchRules(rules, 'x_admin')).toHaveLength(1);
  });

  test('keyword terms are literal and blank terms are ignored', () => {
    expect(compileRule({ kind: 'keyword', pattern: 'a.b' })!.test('axb')).toBe(false);
    expect(compileRule({ kind: 'keyword', pattern: 'a.b' })!.test('x a.b y')).toBe(true);
    expect(compileRule({ kind: 'keyword', pattern: ' | ' })).toBeNull();
  });

  test('regex rules match case-insensitively', () => {
    const rules = [rule({ kind: 'regex', pattern: '@temp[a-z]*\\.org$' })];
    expect(matchRules(rules, 'x@TempMail.org')).toHaveLength(1);
    expect(matchRules(rules, 'x@example.org')).toHaveLength(0);
  });

  test('a pattern that does not compile matches nothing and is reported', () => {
    const bad: AbuseRule[] = [];
    const rules = [rule({ kind: 'regex', pattern: '(' }), rule({ pattern: null })];
    expect(matchRules(rules, 'anything (', (r) => bad.push(r))).toHaveLength(0);
    expect(bad).toHaveLength(2);
    expect(matchRules(rules, 'anything')).toHaveLength(0);
  });

  test('velocity and classifier rules are left to MOD-09', () => {
    expect(isTextRule({ kind: 'velocity' })).toBe(false);
    expect(isTextRule({ kind: 'classifier' })).toBe(false);
    expect(compileRule({ kind: 'velocity', pattern: 'x' })).toBeNull();
    expect(matchRules([rule({ kind: 'classifier', pattern: 'admin' })], 'admin')).toHaveLength(0);
  });

  test('only block_inline blocks', () => {
    const match = { ruleId: 'r', key: 'k' };
    expect(blocksInline([{ ...match, action: 'flag' }])).toBe(false);
    expect(blocksInline([{ ...match, action: 'warn_receiver' }])).toBe(false);
    expect(blocksInline([{ ...match, action: 'auto_restrict' }])).toBe(false);
    expect(
      blocksInline([
        { ...match, action: 'flag' },
        { ...match, action: 'block_inline' },
      ]),
    ).toBe(true);
  });

  test('the evaluator records each matched rule once and nothing when none matched', async () => {
    const asked: [string, string][] = [];
    const recorded: Parameters<AbuseHitRecorder['record']>[0][] = [];
    const source: AbuseRuleSource = {
      activeRules: (surface, locale) => {
        asked.push([surface, locale]);
        return Promise.resolve([
          rule({ id: 'r1', key: 'a', pattern: 'spam', action: 'flag' }),
          rule({ id: 'r2', key: 'b', pattern: 'spam', action: 'block_inline' }),
          rule({ id: 'r3', key: 'c', kind: 'regex', pattern: '[' }),
        ]);
      },
    };
    const { logger, lines } = recordingLogger();
    const evaluator = createAbuseRuleEvaluator({
      source,
      hits: { record: (input) => Promise.resolve(void recorded.push(input)) },
      logger,
    });
    const verdict = await evaluator.evaluate({
      surface: 'email',
      text: 'spam@x.test',
      locale: 'fr',
    });
    expect(asked).toEqual([['email', 'fr']]);
    expect(verdict.blocked).toBe(true);
    expect(verdict.matches.map((m) => m.key)).toEqual(['a', 'b']);
    expect(recorded).toEqual([
      { matches: verdict.matches, surface: 'email', userId: null, subjectRef: null },
    ]);
    expect(lines).toEqual([
      {
        level: 'error',
        message: 'abuse rule skipped',
        fields: { rule: 'c', version: 1, reason: 'compile' },
      },
    ]);

    const clean = await evaluator.evaluate({
      surface: 'nickname',
      text: 'kind words',
      locale: 'en',
      userId: 'u1',
      subjectRef: 's1',
    });
    expect(clean).toEqual({ matches: [], blocked: false });
    expect(recorded).toHaveLength(1);
  });
});

/** Every port as a fake that writes what it was asked to `calls`, so two runs can be compared. */
const harness = (
  options: {
    open?: boolean;
    ageBlocked?: boolean;
    device?: RateLimitCheck['outcome'];
    verdict?: 'meets_strong' | 'failed' | 'unavailable';
    abuseBlocks?: boolean;
    sender?: boolean;
    accounts?: boolean;
    existing?: Record<string, SignupOutcome>;
  } = {},
) => {
  const calls: string[] = [];
  const sent: Parameters<CodeEmailSender['send']>[0][] = [];
  const opened: Parameters<SignupAccounts['open']>[0][] = [];
  const policy: RateLimitPolicy = {
    key: SIGNUP_DEVICE_POLICY,
    scope: 'device',
    maxRequests: 5,
    windowSeconds: 86400,
    lockoutSeconds: null,
    algorithm: 'sliding_window',
    isActive: true,
  };
  const counter: PolicyCounter = {
    hit: (key, subject) => {
      calls.push(`counter ${key} ${subject}`);
      const outcome = options.device ?? 'allowed';
      if (outcome === 'limited' || outcome === 'locked') {
        return Promise.resolve({ outcome, policy, retryAfterSeconds: 60 });
      }
      if (outcome === 'unavailable') return Promise.resolve({ outcome, policy, refuse: true });
      if (outcome === 'skipped') return Promise.resolve({ outcome });
      return Promise.resolve({ outcome: 'allowed', policy, remaining: 4 });
    },
    lockRemaining: () => Promise.resolve(0),
    maxRequests: () => 5,
  };
  const integrity: IntegrityVerifier = {
    verify: (input) => {
      calls.push(`integrity ${input.platform} ${input.token} ${input.nonce}`);
      return Promise.resolve(options.verdict ?? 'meets_strong');
    },
  };
  const abuse: AbuseRuleEvaluator = {
    evaluate: (check) => {
      calls.push(`abuse ${check.surface} ${check.locale}`);
      return Promise.resolve({ matches: [], blocked: options.abuseBlocks ?? false });
    },
  };
  const challenge: OtpChallenge = {
    id: 'c1',
    purpose: 'signup_email',
    channel: 'email',
    userId: null,
    destinationHash: 'd',
    codeHash: 'h',
    expiresAt: new Date(AT.getTime() + 600_000),
    attempts: 0,
    maxAttempts: 5,
    sends: 1,
    lastSentAt: AT,
    lockedUntil: null,
    consumedAt: null,
    createdAt: AT,
  };
  const otp: OtpService = {
    issue: (input) => {
      calls.push(`issue ${input.purpose} ${input.channel} ip=${input.ip}`);
      return Promise.resolve({
        challengeId: 'c1',
        code: '123456',
        hint: 'n***@example.test',
        expiresAt: new Date(AT.getTime() + 600_000),
        resendAt: new Date(AT.getTime() + 60_000),
      });
    },
    verifyChallenge: () => Promise.reject(new Error('not used by sign-up')),
    verify: (input) => {
      calls.push(`verify ${input.purpose} ${input.destination} ${input.code}`);
      if (input.code !== '123456') return Promise.reject(new ProblemError('code_wrong'));
      return Promise.resolve(challenge);
    },
  };
  const deps: EmailSignupDeps = {
    deviceBans: { isBanned: () => Promise.resolve(false) },
    gate: {
      isOpen: (platform) => {
        calls.push(`gate ${platform}`);
        return Promise.resolve(options.open ?? true);
      },
    },
    ageGate: {
      isBlocked: (hash) => {
        calls.push(`age ${hash}`);
        return Promise.resolve(options.ageBlocked ?? false);
      },
    },
    counter,
    integrity,
    abuse,
    otp,
    logger: recordingLogger().logger,
  };
  if (options.sender ?? true) {
    deps.sender = {
      send: (input) => {
        calls.push(`send ${input.purpose} ${input.locale}`);
        sent.push(input);
        return Promise.resolve();
      },
    };
  }
  if (options.accounts ?? true) {
    deps.accounts = {
      open: (input) => {
        opened.push(input);
        const known = options.existing?.[input.email];
        return Promise.resolve(
          known ?? {
            outcome: 'onboarding',
            onboardingStep: 3,
            tokens: {
              accessToken: 'a',
              accessTokenExpiresAt: AT,
              refreshToken: 'r',
              refreshTokenExpiresAt: AT,
            },
          },
        );
      },
    };
  }
  return { signup: createEmailSignup(deps), calls, sent, opened };
};

const startInput = (email: string) => ({
  email,
  deviceId: DEVICE,
  integrityToken: 'token',
  locale: 'pcm' as const,
  platform: 'android' as const,
  ip: '198.51.100.7',
});

const verifyInput = (email: string, code = '123456') => ({
  email,
  code,
  deviceId: DEVICE,
  integrityToken: null,
  locale: 'en' as const,
  platform: 'ios' as const,
  ip: 'unknown',
  clientKind: 'app' as const,
});

describe('email/start', () => {
  test('sends a code and answers the resend and expiry times', async () => {
    const { signup, calls, sent } = harness();
    const result = await signup.start(startInput('  New.Person@Example.test '));
    expect(result).toEqual({
      resendAt: new Date(AT.getTime() + 60_000),
      expiresAt: new Date(AT.getTime() + 600_000),
    });
    expect(calls).toEqual([
      'gate android',
      `counter signup.device ${DEVICE_HASH}`,
      `age ${DEVICE_HASH}`,
      `integrity android token ${integrityNonce(DEVICE, NEW_ADDRESS)}`,
      'abuse email pcm',
      'issue signup_email email ip=198.51.100.7',
      'send signup_email pcm',
    ]);
    expect(sent).toEqual([
      {
        to: NEW_ADDRESS,
        code: '123456',
        purpose: 'signup_email',
        locale: 'pcm',
        expiresAt: new Date(AT.getTime() + 600_000),
        challengeId: 'c1',
        memberId: null,
      },
    ]);
  });

  test('does the same work for an address with an account (GAP-MOD03-47)', async () => {
    const existing = { [MEMBER_ADDRESS]: { outcome: 'account_exists' as const } };
    const a = harness({ existing });
    const b = harness({ existing });
    const forNew = await a.signup.start(startInput(NEW_ADDRESS));
    const forMember = await b.signup.start(startInput(MEMBER_ADDRESS));
    expect(forMember).toEqual(forNew);
    const withoutNonce = (calls: string[]) => calls.map((c) => c.replace(/ [0-9a-f]{64}$/, ''));
    expect(withoutNonce(b.calls)).toEqual(withoutNonce(a.calls));
    // No account is looked up at start: the accounts port is used only by verify.
    expect(a.opened).toHaveLength(0);
    expect(b.opened).toHaveLength(0);
  });

  test('refuses a malformed address before anything is counted', async () => {
    const { signup, calls } = harness();
    const problem = await problemOf(signup.start(startInput('not-an-address')));
    expect(problem.code).toBe('validation');
    expect(problem.details.errors).toEqual([
      { path: 'email', code: 'invalid_format', message: 'Not an e-mail address' },
    ]);
    expect(calls).toEqual([]);
  });

  test('refuses while registration.open is off', async () => {
    const { signup, calls } = harness({ open: false });
    expect((await problemOf(signup.start(startInput(NEW_ADDRESS)))).code).toBe(
      'registration_closed',
    );
    expect(calls).toEqual(['gate android']);
  });

  test('answers 503 for every address alike with no sender (no field key; P-0977)', async () => {
    const existing = { [MEMBER_ADDRESS]: { outcome: 'account_exists' as const } };
    for (const email of [NEW_ADDRESS, MEMBER_ADDRESS]) {
      const { signup, calls } = harness({ sender: false, existing });
      expect((await problemOf(signup.start(startInput(email)))).code).toBe(
        'dependency_unavailable',
      );
      expect(calls).toEqual(['gate android']);
    }
  });

  test('counts the device and refuses over the limit (rule 9)', async () => {
    for (const outcome of ['limited', 'locked'] as const) {
      const problem = await problemOf(
        harness({ device: outcome }).signup.start(startInput(NEW_ADDRESS)),
      );
      expect(problem.code).toBe('rate_limited');
      expect(problem.details.retry_after_seconds).toBe(60);
    }
    const down = await problemOf(
      harness({ device: 'unavailable' }).signup.start(startInput(NEW_ADDRESS)),
    );
    expect(down.code).toBe('dependency_unavailable');
    await harness({ device: 'skipped' }).signup.start(startInput(NEW_ADDRESS));
  });

  test('refuses a device under the age-gate block (rule 20)', async () => {
    const { signup, calls } = harness({ ageBlocked: true });
    expect((await problemOf(signup.start(startInput(NEW_ADDRESS)))).code).toBe('age_gate_blocked');
    expect(calls.some((c) => c.startsWith('issue'))).toBe(false);
  });

  test('refuses a failed integrity verdict and goes on when unavailable (rule 10)', async () => {
    expect(
      (await problemOf(harness({ verdict: 'failed' }).signup.start(startInput(NEW_ADDRESS)))).code,
    ).toBe('integrity_failed');
    const { signup, sent } = harness({ verdict: 'unavailable' });
    await signup.start({ ...startInput(NEW_ADDRESS), integrityToken: null });
    expect(sent).toHaveLength(1);
  });

  test('refuses floor-list and admin-rule disposable addresses (rule 3, GAP-MOD03-50)', async () => {
    const floor = harness();
    const fromFloor = await problemOf(floor.signup.start(startInput('x@mailinator.com')));
    expect(fromFloor.code).toBe('validation');
    expect(fromFloor.details.errors?.[0]?.code).toBe('disposable_email');
    // The admin rules are still evaluated, so their hits are recorded.
    expect(floor.calls).toContain('abuse email pcm');
    const fromRule = await problemOf(
      harness({ abuseBlocks: true }).signup.start(startInput(NEW_ADDRESS)),
    );
    expect(fromRule.details.errors?.[0]?.code).toBe('disposable_email');
  });
});

describe('email/verify', () => {
  test('opens an onboarding account for a right code', async () => {
    const { signup, calls, opened } = harness();
    const result = await signup.verify(verifyInput('New.Person@example.test'));
    expect(result.outcome).toBe('onboarding');
    expect(calls).toEqual([
      `integrity ios null ${integrityNonce(DEVICE, NEW_ADDRESS)}`,
      `age ${DEVICE_HASH}`,
      `verify signup_email ${NEW_ADDRESS} 123456`,
    ]);
    expect(opened).toEqual([
      {
        email: NEW_ADDRESS,
        locale: 'en',
        deviceHash: DEVICE_HASH,
        platform: 'ios',
        verdict: 'meets_strong',
        // `clientIp` falls back to "unknown", which is not an address.
        ip: null,
        clientKind: 'app',
      },
    ]);
  });

  test('P-1355: an address inet does not take opens the account with no address', async () => {
    const { signup, opened } = harness();
    const result = await signup.verify({
      ...verifyInput('New.Person@example.test'),
      ip: 'fe80::1%eth0',
    });
    expect(result.outcome).toBe('onboarding');
    expect(opened[0]?.ip).toBeNull();
  });

  test('answers account_exists for an account past onboarding', async () => {
    const { signup } = harness({
      existing: { [MEMBER_ADDRESS]: { outcome: 'account_exists' } },
    });
    expect(await signup.verify(verifyInput(MEMBER_ADDRESS))).toEqual({ outcome: 'account_exists' });
  });

  test('a wrong code opens nothing', async () => {
    const { signup, opened } = harness();
    expect((await problemOf(signup.verify(verifyInput(NEW_ADDRESS, '000000')))).code).toBe(
      'code_wrong',
    );
    expect(opened).toHaveLength(0);
  });

  test('without the session service it answers 503 before the code is used', async () => {
    const { signup, calls } = harness({ accounts: false });
    expect((await problemOf(signup.verify(verifyInput(NEW_ADDRESS)))).code).toBe(
      'dependency_unavailable',
    );
    expect(calls).toEqual([]);
  });

  test('a failed integrity verdict refuses before the code is used', async () => {
    const { signup, calls } = harness({ verdict: 'failed' });
    expect((await problemOf(signup.verify(verifyInput(NEW_ADDRESS)))).code).toBe(
      'integrity_failed',
    );
    expect(calls.some((c) => c.startsWith('verify'))).toBe(false);
  });

  test('a device under the age-gate block opens nothing and keeps the code (rule 20)', async () => {
    const { signup, calls, opened } = harness({ ageBlocked: true });
    expect((await problemOf(signup.verify(verifyInput(NEW_ADDRESS)))).code).toBe(
      'age_gate_blocked',
    );
    expect(calls.some((c) => c.startsWith('verify'))).toBe(false);
    expect(opened).toHaveLength(0);
  });

  test('refuses a malformed address', async () => {
    const { signup } = harness();
    expect((await problemOf(signup.verify(verifyInput('broken')))).code).toBe('validation');
  });
});

describe('routes', () => {
  const policies: RateLimitPolicy[] = [
    {
      key: SIGNUP_IP_POLICY,
      scope: 'ip',
      maxRequests: 2,
      windowSeconds: 3600,
      lockoutSeconds: null,
      algorithm: 'sliding_window',
      isActive: true,
    },
  ];
  const rateLimits = async (): Promise<RateLimits> => {
    const store = createPolicyStore(staticPolicySource(policies));
    await store.reload();
    return { policies: store, limiter: createMemoryRateLimiter() };
  };

  const appWith = async (signup?: EmailSignup, web?: WebSessionOptions) => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountSignupRoutes(v1, {
      rateLimits: await rateLimits(),
      ...(signup ? { signup } : {}),
      ...(web ? { web } : {}),
    });
    app.route('/', v1);
    return app;
  };

  const send = (
    app: Awaited<ReturnType<typeof appWith>>,
    path: string,
    body: unknown,
    platform: string | null = 'android',
    extra: Record<string, string> = {},
  ) =>
    app.request(`/v1/auth/email/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.9',
        ...(platform ? { 'X-Client-Platform': platform } : {}),
        ...extra,
      },
      body: JSON.stringify(body),
    });

  const startBody = { email: NEW_ADDRESS, device_id: DEVICE, locale: 'en' };
  const verifyBody = { email: NEW_ADDRESS, code: '123456', device_id: DEVICE, locale: 'en' };

  test('email/start answers 202 with the two times', async () => {
    const { signup, calls } = harness();
    const res = await send(await appWith(signup), 'start', startBody);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      resend_at: '2026-12-09T12:01:00.000Z',
      expires_at: '2026-12-09T12:10:00.000Z',
    });
    expect(calls).toContain('issue signup_email email ip=203.0.113.9');
    expect(calls).toContain(`integrity android null ${integrityNonce(DEVICE, NEW_ADDRESS)}`);
  });

  test('email/start counts signup.ip for every call', async () => {
    const app = await appWith(harness().signup);
    expect((await send(app, 'start', startBody)).status).toBe(202);
    expect((await send(app, 'start', startBody)).status).toBe(202);
    const third = await send(app, 'start', startBody);
    expect(third.status).toBe(429);
    expect(((await third.json()) as { reason: string }).reason).toBe('rate_limited');
  });

  test('both routes need the platform header and a well-formed device id', async () => {
    const app = await appWith(harness().signup);
    expect((await send(app, 'verify', verifyBody, null)).status).toBe(422);
    expect((await send(app, 'verify', verifyBody, 'windows')).status).toBe(422);
    expect((await send(app, 'verify', { ...verifyBody, device_id: 'short' })).status).toBe(422);
    expect((await send(app, 'start', { ...startBody, device_id: 'has space here' })).status).toBe(
      422,
    );
  });

  test('email/verify answers the onboarding session, not cached', async () => {
    const res = await send(await appWith(harness().signup), 'verify', verifyBody, 'web');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      outcome: 'onboarding',
      onboarding_step: 3,
      tokens: {
        token_type: 'Bearer',
        access_token: 'a',
        access_token_expires_at: AT.toISOString(),
        refresh_token: 'r',
        refresh_token_expires_at: AT.toISOString(),
      },
    });
  });

  // P-0211 (rule 28, TRX-145; closes GAP-MOD03-80): in the web app's cookie mode the onboarding
  // session's refresh token is set in the HttpOnly cookie and left out of `tokens`.
  test('email/verify in web mode sets the refresh cookie and answers no refresh token', async () => {
    const web: WebSessionOptions = {
      appEnv: 'staging',
      allowedOrigins: ['https://pay.example.test'],
    };
    const res = await send(await appWith(harness().signup, web), 'verify', verifyBody, 'web', {
      'X-Client-Mode': 'web',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toStartWith('__Host-mm_refresh=r;');
    expect(res.headers.get('set-cookie')).toContain('HttpOnly');
    expect(await res.json()).toEqual({
      outcome: 'onboarding',
      onboarding_step: 3,
      tokens: {
        token_type: 'Bearer',
        access_token: 'a',
        access_token_expires_at: AT.toISOString(),
        refresh_token_expires_at: AT.toISOString(),
      },
    });
  });

  test('email/verify in web mode without the cookie options is 503; nothing checked or opened', async () => {
    const { signup, calls, opened } = harness();
    const res = await send(await appWith(signup), 'verify', verifyBody, 'web', {
      'X-Client-Mode': 'web',
    });
    expect(res.status).toBe(503);
    expect(calls).toEqual([]);
    expect(opened).toEqual([]);
  });

  test('email/verify answers account_exists with no tokens', async () => {
    const signup = harness({ existing: { [NEW_ADDRESS]: { outcome: 'account_exists' } } }).signup;
    const res = await send(await appWith(signup), 'verify', verifyBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'account_exists' });
  });

  test('a wrong code is 422 code_wrong', async () => {
    const res = await send(await appWith(harness().signup), 'verify', {
      ...verifyBody,
      code: '000000',
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { reason: string }).reason).toBe('code_wrong');
  });

  test('both answer 503 when sign-up is not wired', async () => {
    const app = await appWith();
    for (const [path, body] of [
      ['start', startBody],
      ['verify', verifyBody],
    ] as const) {
      const res = await send(app, path, body);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { reason: string }).reason).toBe('dependency_unavailable');
    }
  });
});

describe('composition', () => {
  test('the module reads registration.open for the caller platform', async () => {
    const asked: [string, unknown][] = [];
    const store = createPolicyStore(staticPolicySource([]));
    await store.reload();
    const signup = createEmailSignupModule({
      database: {} as never,
      redis: {} as never,
      rateLimits: { policies: store, limiter: createMemoryRateLimiter() },
      flags: {
        isOn: (key, caller) => {
          asked.push([key, caller]);
          return Promise.resolve(false);
        },
      },
      integrity: localIntegrityVerifier,
      logger: createLogger('error'),
    });
    expect((await problemOf(signup.start(startInput(NEW_ADDRESS)))).code).toBe(
      'registration_closed',
    );
    expect(asked).toEqual([[REGISTRATION_OPEN_FLAG, { platform: 'android' }]]);
    // Without sessions there is no accounts side: verify refuses before touching anything.
    expect((await problemOf(signup.verify(verifyInput(NEW_ADDRESS)))).code).toBe(
      'dependency_unavailable',
    );
  });

  test('fingerprint hashes match what the routes send', () => {
    expect(fingerprintHash(DEVICE)).toBe(DEVICE_HASH);
  });
});
