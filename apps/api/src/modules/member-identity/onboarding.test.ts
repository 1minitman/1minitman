import { describe, expect, test } from 'bun:test';
import { onboardingCompleteRoute, onboardingStepRoute } from '@1minitman/contracts/routes';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger, type Logger } from '../../platform/logger';
import type { AbuseRuleEvaluator } from './application/abuse-rules';
import {
  createOnboarding,
  type NewProfile,
  type Onboarding,
  type OnboardingDeps,
  type OnboardingDraft,
  type OnboardingInput,
  type OnboardingStore,
  type OnboardingTx,
} from './application/onboarding';
import {
  ageOn,
  defaultNickname,
  FINAL_ONBOARDING_STEP,
  isCalendarDate,
  judgeBirthDate,
  nicknameHasContactDetails,
  nicknameProblem,
  normaliseName,
  stepAfter,
  stepApplies,
  utcDay,
  type SignupPath,
} from './domain/onboarding';
import { mountOnboardingRoutes } from './http/onboarding-routes';
import { entitlementCacheKey, redisSessionCleanup } from './infrastructure/onboarding-store';

// MOD-03-API-03b, unit level: the step rules, the use case over an in-memory account, and the two
// routes behind the real member guard. The database side is in onboarding.integration.test.ts.

const NOW = new Date('2026-12-09T12:00:00.000Z');
const MEMBER = '01936f8e-0000-7000-8000-0000000000c1';
const SESSION = '01936f8e-0000-7000-8000-0000000000c2';
const CALLER = { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' };

const problemOf = async (promise: Promise<unknown>): Promise<ProblemError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a ProblemError');
};

describe('step rules (TRX-159)', () => {
  test('the e-mail path walks 3, 4, 5 … 9; a provider path skips the password', () => {
    const email: SignupPath = 'email';
    expect(stepAfter('name', email)).toBe(4);
    expect(stepAfter('password', email)).toBe(5);
    expect(stepAfter('birth_date', email)).toBe(6);
    expect(stepAfter('gender', email)).toBe(7);
    expect(stepAfter('interested_in', email)).toBe(8);
    expect(stepAfter('intention', email)).toBe(9);
    expect(stepAfter('name', 'google')).toBe(5);
    expect(stepAfter('name', 'apple')).toBe(5);
    expect(stepApplies('password', 'email')).toBe(true);
    expect(stepApplies('password', 'apple')).toBe(false);
    expect(stepApplies('name', 'google')).toBe(true);
    expect(FINAL_ONBOARDING_STEP).toBe(10);
  });

  test('calendar dates and ages are counted as age_years() does', () => {
    expect(isCalendarDate('2000-02-29')).toBe(true);
    expect(isCalendarDate('2001-02-29')).toBe(false);
    expect(isCalendarDate('2001-13-01')).toBe(false);
    expect(isCalendarDate('01-01-2001')).toBe(false);
    expect(ageOn('2008-12-09', '2026-12-09')).toBe(18);
    expect(ageOn('2008-12-10', '2026-12-09')).toBe(17);
    expect(ageOn('2008-11-10', '2026-12-09')).toBe(18);
    expect(ageOn('2009-01-01', '2026-12-09')).toBe(17);
    expect(utcDay(new Date('2026-12-09T23:59:59-05:00'))).toBe('2026-12-10');
  });

  test('18 on the day (UTC) is enough; before 1900 or after today is out of range', () => {
    expect(judgeBirthDate('2008-12-09', NOW)).toBe('ok');
    expect(judgeBirthDate('2008-12-10', NOW)).toBe('under_age');
    expect(judgeBirthDate('1900-01-01', NOW)).toBe('out_of_range');
    expect(judgeBirthDate('1900-01-02', NOW)).toBe('ok');
    expect(judgeBirthDate('2026-12-10', NOW)).toBe('out_of_range');
    expect(judgeBirthDate('2026-12-09', NOW)).toBe('under_age');
  });

  test('names are trimmed and their spaces collapsed', () => {
    expect(normaliseName('  Ada   Lovelace ')).toBe('Ada Lovelace');
  });

  test('the default nickname is the first name cut to 20 characters (GAP-MOD03-53)', () => {
    expect(defaultNickname(' Ada ')).toBe('Ada');
    expect(defaultNickname('Oluwaseyifunmi Adebayo-Ola')).toBe('Oluwaseyifunmi Adeba');
    expect(defaultNickname('Abcdefghijklmnopqrs Tuv')).toBe('Abcdefghijklmnopqrs');
    expect(Array.from(defaultNickname('Ọlá'.repeat(10)))).toHaveLength(20);
  });

  test('the nickname contact check mirrors ck_profiles_nickname_contact', () => {
    for (const bad of ['ada12345', 'ada 123-45', 'ada@home', 'ada.com', 'www.ada', 'http://a']) {
      expect(nicknameHasContactDetails(bad)).toBe(true);
    }
    for (const ok of ['Ada', 'Ada 1234', 'Ada.come', 'Ade-Ola']) {
      expect(nicknameHasContactDetails(ok)).toBe(false);
    }
    expect(nicknameProblem('A')).toBe('too_short');
    expect(nicknameProblem('ada.ng')).toBe('contact_details');
    expect(nicknameProblem('Ada')).toBeNull();
  });
});

interface Account {
  status: string;
  step: number;
  path: SignupPath;
  locale: string;
  firstName: string | null;
  lastName: string | null;
  draft: OnboardingDraft;
  profile: NewProfile | null;
  passwordHash: string | null;
  setupDone: boolean;
  completed: number;
  deleted: boolean;
  hasDevice: boolean;
}

/** One account in memory with the store's rules; a failed run leaves it as it was. */
const memoryStore = (seed: Partial<Account> = {}) => {
  const account: Account = {
    status: 'onboarding',
    step: 3,
    path: 'email',
    locale: 'en',
    firstName: null,
    lastName: null,
    draft: {},
    profile: null,
    passwordHash: null,
    setupDone: false,
    completed: 0,
    deleted: false,
    hasDevice: true,
    ...seed,
  };
  const blocked: string[] = [];
  const store: OnboardingStore = {
    async inTransaction(memberId, run) {
      expect(memberId).toBe(MEMBER);
      const before = structuredClone(account);
      const tx: OnboardingTx = {
        state: () =>
          Promise.resolve(
            account.deleted
              ? null
              : {
                  status: account.status,
                  step: account.step,
                  path: account.path,
                  locale: account.locale,
                  firstName: account.firstName,
                  draft: structuredClone(account.draft),
                  profileBirthDate: account.profile?.birthDate ?? null,
                  hasProfile: account.profile !== null,
                },
          ),
        saveName: (first, last) => {
          account.firstName = first;
          account.lastName = last;
          return Promise.resolve();
        },
        savePassword: (hash) => Promise.resolve(void (account.passwordHash = hash)),
        saveDraft: (draft) => Promise.resolve(void (account.draft = draft)),
        saveProfileAnswer: (field, value) => {
          const key = { gender: 'gender', interested_in: 'interestedIn', intention: 'intention' }[
            field
          ] as 'gender';
          account.profile![key] = value as 'man';
          return Promise.resolve();
        },
        createProfile: (profile) => {
          account.profile = profile;
          account.draft = {};
          return Promise.resolve();
        },
        setStep: (step) => Promise.resolve(void (account.step = step)),
        setupDone: () => Promise.resolve(account.setupDone),
        complete: () => {
          account.status = 'active';
          account.completed += 1;
          return Promise.resolve();
        },
        removeUnderAge: (sessionId) => {
          if (account.hasDevice) blocked.push(sessionId);
          account.deleted = true;
          return Promise.resolve(account.hasDevice);
        },
      };
      try {
        return await run(tx);
      } catch (error) {
        Object.assign(account, before);
        throw error;
      }
    },
  };
  return { store, account, blocked };
};

const recordingLogger = () => {
  const lines: string[] = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (message) => void lines.push(message),
    error: () => {},
    child: () => logger,
  };
  return { logger, lines };
};

const harness = (
  seed: Partial<Account> = {},
  options: {
    blockedWords?: string[];
    onNickname?: () => void;
    cleanup?: OnboardingDeps['cleanup'];
  } = {},
) => {
  const { store, account, blocked } = memoryStore(seed);
  const evaluated: [string, string][] = [];
  const abuse: AbuseRuleEvaluator = {
    evaluate: (check) => {
      evaluated.push([check.surface, check.text]);
      if (check.surface === 'nickname') options.onNickname?.();
      const hit = (options.blockedWords ?? []).find((w) => check.text.toLowerCase().includes(w));
      if (!hit) return Promise.resolve({ matches: [], blocked: false });
      const key = hit === 'admin' ? 'reserved_names' : 'custom.rule';
      return Promise.resolve({
        matches: [{ ruleId: 'r', key, action: 'block_inline' as const }],
        blocked: true,
      });
    },
  };
  const denied: string[] = [];
  const cleared: string[] = [];
  const { logger, lines } = recordingLogger();
  const onboarding = createOnboarding({
    store,
    abuse,
    newPassword: (raw) =>
      raw.length < 8
        ? Promise.reject(
            new ProblemError('validation', {
              errors: [{ path: 'password', code: 'too_short', message: 'short' }],
            }),
          )
        : Promise.resolve(`$argon2id$${raw}`),
    cleanup: options.cleanup ?? {
      denySession: (id) => Promise.resolve(void denied.push(id)),
      clearEntitlements: (id) => Promise.resolve(void cleared.push(id)),
    },
    logger,
    now: () => NOW,
  });
  const save = (input: OnboardingInput) => onboarding.save(CALLER, input);
  return { onboarding, save, account, blocked, evaluated, denied, cleared, lines };
};

const name = (firstName: string, lastName: string | null = null): OnboardingInput => ({
  step: 'name',
  firstName,
  lastName,
});
const ADULT = '1998-04-21';

/** Walks an e-mail account from E3 up to C4 included. */
const walk = async (h: ReturnType<typeof harness>, firstName = 'Ada') => {
  await h.save(name(firstName, 'Lovelace'));
  await h.save({ step: 'password', password: 'correct horse' });
  await h.save({ step: 'birth_date', birthDate: ADULT });
  await h.save({ step: 'gender', gender: 'woman' });
  await h.save({ step: 'interested_in', interestedIn: 'men' });
  return h.save({ step: 'intention', intention: 'long_term' });
};

describe('onboarding steps (rule 19)', () => {
  test('each step saves and answers the next; C4 creates the profile from the draft', async () => {
    const h = harness();
    expect(await h.save(name('  Ada ', ' Lovelace '))).toEqual({ step: 4 });
    expect(h.account).toMatchObject({ firstName: 'Ada', lastName: 'Lovelace' });
    expect(await h.save({ step: 'password', password: 'correct horse' })).toEqual({ step: 5 });
    expect(h.account.passwordHash).toBe('$argon2id$correct horse');
    expect(await h.save({ step: 'birth_date', birthDate: ADULT })).toEqual({ step: 6 });
    expect(h.account.draft).toEqual({
      birth_date: ADULT,
      birth_date_locked_at: NOW.toISOString(),
    });
    expect(await h.save({ step: 'gender', gender: 'woman' })).toEqual({ step: 7 });
    expect(await h.save({ step: 'interested_in', interestedIn: 'men' })).toEqual({ step: 8 });
    expect(await h.save({ step: 'intention', intention: 'long_term' })).toEqual({ step: 9 });
    expect(h.account.profile).toEqual({
      nickname: 'Ada',
      nicknameIsDefault: true,
      birthDate: ADULT,
      birthDateLockedAt: NOW.toISOString(),
      gender: 'woman',
      interestedIn: 'men',
      intention: 'long_term',
    });
    expect(h.account.draft).toEqual({});
    expect(h.evaluated).toEqual([
      ['first_name', 'Ada'],
      ['nickname', 'Ada'],
    ]);
  });

  test('a blank last name is stored as none', async () => {
    const h = harness();
    await h.save(name('Ada', '   '));
    expect(h.account.lastName).toBeNull();
    await h.save(name('Ada', null));
    expect(h.account.lastName).toBeNull();
  });

  test('resume: a step already done may be sent again and the step does not go back', async () => {
    const h = harness();
    await walk(h);
    expect(await h.save(name('Ada', 'King'))).toEqual({ step: 9 });
    expect(h.account.lastName).toBe('King');
    expect(await h.save({ step: 'password', password: 'another horse' })).toEqual({ step: 9 });
    expect(await h.save({ step: 'birth_date', birthDate: ADULT })).toEqual({ step: 9 });
    // After C4 the answers go to the profile.
    expect(await h.save({ step: 'gender', gender: 'man' })).toEqual({ step: 9 });
    expect(await h.save({ step: 'interested_in', interestedIn: 'both' })).toEqual({ step: 9 });
    expect(await h.save({ step: 'intention', intention: 'friends' })).toEqual({ step: 9 });
    expect(h.account.profile).toMatchObject({
      gender: 'man',
      interestedIn: 'both',
      intention: 'friends',
    });
  });

  test('before C4 a step sent again changes the draft only', async () => {
    const h = harness();
    await h.save(name('Ada'));
    await h.save({ step: 'password', password: 'correct horse' });
    await h.save({ step: 'birth_date', birthDate: ADULT });
    await h.save({ step: 'gender', gender: 'woman' });
    expect(await h.save({ step: 'gender', gender: 'man' })).toEqual({ step: 7 });
    await h.save({ step: 'interested_in', interestedIn: 'men' });
    expect(await h.save({ step: 'interested_in', interestedIn: 'women' })).toEqual({ step: 8 });
    expect(h.account.draft).toMatchObject({ gender: 'man', interested_in: 'women' });
    expect(h.account.profile).toBeNull();
  });

  test('a later step is refused', async () => {
    const h = harness();
    const problem = await problemOf(h.save({ step: 'birth_date', birthDate: ADULT }));
    expect(problem.code).toBe('illegal_state');
    expect(h.account.step).toBe(3);
  });

  test('the birth date is locked once saved, also against an under-18 date', async () => {
    const h = harness();
    await walk(h);
    expect((await problemOf(h.save({ step: 'birth_date', birthDate: '1990-01-01' }))).code).toBe(
      'illegal_state',
    );
    expect((await problemOf(h.save({ step: 'birth_date', birthDate: '2015-01-01' }))).code).toBe(
      'illegal_state',
    );
    expect(h.account.deleted).toBe(false);
    // Locked in the draft too, before C4.
    const early = harness({ step: 6, draft: { birth_date: ADULT, birth_date_locked_at: 'x' } });
    expect(
      (await problemOf(early.save({ step: 'birth_date', birthDate: '1990-01-01' }))).code,
    ).toBe('illegal_state');
  });

  test('a provider account skips the password and is refused one (rule 19)', async () => {
    const h = harness({ path: 'google' });
    expect(await h.save(name('Ada'))).toEqual({ step: 5 });
    expect((await problemOf(h.save({ step: 'password', password: 'correct horse' }))).code).toBe(
      'illegal_state',
    );
    expect(h.account.passwordHash).toBeNull();
  });

  test('a provider nickname in the draft is used at C4', async () => {
    const h = harness({
      path: 'apple',
      step: 8,
      firstName: 'Ada',
      draft: {
        birth_date: ADULT,
        birth_date_locked_at: NOW.toISOString(),
        gender: 'woman',
        interested_in: 'men',
        nickname: 'Ladybird',
      },
    });
    await h.save({ step: 'intention', intention: 'friends' });
    expect(h.account.profile).toMatchObject({ nickname: 'Ladybird', nicknameIsDefault: true });
  });

  test('a nickname chosen on E4 before C4 is stored as not the default (TRX-159 (3))', async () => {
    const h = harness({
      step: 8,
      firstName: 'Ada',
      draft: {
        birth_date: ADULT,
        birth_date_locked_at: NOW.toISOString(),
        gender: 'woman',
        interested_in: 'men',
        nickname: 'Ladybird',
        nickname_source: 'chosen',
      },
    });
    await h.save({ step: 'intention', intention: 'friends' });
    expect(h.account.profile).toMatchObject({ nickname: 'Ladybird', nicknameIsDefault: false });
  });

  test('a C4 that finishes elsewhere while the nickname is checked is updated, not doubled', async () => {
    // The callback runs later, inside save(), when `h` is set.
    const h: ReturnType<typeof harness> = harness(
      {},
      {
        onNickname: () => {
          h.account.profile = {
            nickname: 'Ada',
            nicknameIsDefault: true,
            birthDate: ADULT,
            birthDateLockedAt: NOW.toISOString(),
            gender: 'woman',
            interestedIn: 'men',
            intention: 'long_term',
          };
          h.account.step = 9;
        },
      },
    );
    await h.save(name('Ada'));
    await h.save({ step: 'password', password: 'correct horse' });
    await h.save({ step: 'birth_date', birthDate: ADULT });
    await h.save({ step: 'gender', gender: 'woman' });
    await h.save({ step: 'interested_in', interestedIn: 'men' });
    expect(await h.save({ step: 'intention', intention: 'friends' })).toEqual({ step: 9 });
    expect(h.account.profile).toMatchObject({ nickname: 'Ada', intention: 'friends' });
  });

  test('C4 without the earlier answers is refused', async () => {
    const h = harness({ step: 8, firstName: 'Ada', draft: { birth_date: ADULT } });
    expect((await problemOf(h.save({ step: 'intention', intention: 'friends' }))).code).toBe(
      'illegal_state',
    );
    expect(h.account.profile).toBeNull();
  });

  test('an account that is not in onboarding is refused', async () => {
    for (const status of ['active', 'suspended']) {
      const h = harness({ status, step: 10 });
      expect((await problemOf(h.save(name('Ada')))).code).toBe('illegal_state');
    }
    const gone = harness({ deleted: true });
    expect((await problemOf(gone.save(name('Ada')))).code).toBe('illegal_state');
  });
});

describe('names and the nickname (rule 24, GAP-MOD03-53)', () => {
  test('a blank first name is required', async () => {
    const problem = await problemOf(harness().save(name('   ')));
    expect(problem.details.errors).toEqual([
      { path: 'first_name', code: 'required', message: 'Enter a first name' },
    ]);
  });

  test('a reserved first name is refused before anything is saved', async () => {
    const h = harness({}, { blockedWords: ['admin', 'spam'] });
    const reserved = await problemOf(h.save(name('Admin')));
    expect(reserved.details.errors?.[0]).toMatchObject({ path: 'first_name', code: 'reserved' });
    const other = await problemOf(h.save(name('Spammy')));
    expect(other.details.errors?.[0]).toMatchObject({ path: 'first_name', code: 'not_allowed' });
    expect(h.account).toMatchObject({ firstName: null, step: 3 });
  });

  test('a first name that cannot be a nickname stops C4 with a nickname problem', async () => {
    const short = harness();
    expect((await problemOf(walk(short, 'A'))).details.errors?.[0]).toMatchObject({
      path: 'nickname',
      code: 'too_short',
    });
    expect(short.account).toMatchObject({ step: 8, profile: null });
    expect(short.account.draft.interested_in).toBe('men');

    const contact = harness();
    expect((await problemOf(walk(contact, 'Ada.com'))).details.errors?.[0]).toMatchObject({
      path: 'nickname',
      code: 'contact_details',
    });

    const blocked = harness({}, { blockedWords: ['spam'] });
    await blocked.save(name('Ada'));
    blocked.account.firstName = 'Spammy';
    await blocked.save({ step: 'password', password: 'correct horse' });
    await blocked.save({ step: 'birth_date', birthDate: ADULT });
    await blocked.save({ step: 'gender', gender: 'woman' });
    await blocked.save({ step: 'interested_in', interestedIn: 'men' });
    const problem = await problemOf(blocked.save({ step: 'intention', intention: 'friends' }));
    expect(problem.details.errors?.[0]).toMatchObject({ path: 'nickname', code: 'not_allowed' });
  });

  test('a password the credential core refuses is not saved', async () => {
    const h = harness({ step: 4, firstName: 'Ada' });
    const problem = await problemOf(h.save({ step: 'password', password: 'short' }));
    expect(problem.details.errors?.[0]).toMatchObject({ path: 'password', code: 'too_short' });
    expect(h.account).toMatchObject({ passwordHash: null, step: 4 });
  });
});

describe('the age gate (rule 20, TRX-060)', () => {
  test('under 18: the account is removed, the device blocked, the session ended', async () => {
    const h = harness({ step: 5, firstName: 'Ada' });
    const problem = await problemOf(h.save({ step: 'birth_date', birthDate: '2008-12-10' }));
    expect(problem.code).toBe('age_gate_blocked');
    expect(h.account.deleted).toBe(true);
    expect(h.blocked).toEqual([SESSION]);
    expect(h.denied).toEqual([SESSION]);
    // No birth date is kept anywhere.
    expect(h.account.draft).toEqual({});
  });

  test('P-1022: a deny-list write that times out is no success; the account is gone anyway', async () => {
    const silent = () => new Promise<never>(() => {});
    const h = harness(
      { step: 5, firstName: 'Ada' },
      { cleanup: redisSessionCleanup({ set: silent, del: silent }, 20) },
    );
    const outcome = await h.save({ step: 'birth_date', birthDate: '2008-12-10' }).then(
      () => 'saved',
      (error: unknown) => (error instanceof ProblemError ? error.code : 'failed'),
    );
    // Not age_gate_blocked, the answer that reports the session ended: the Redis failure surfaces.
    expect(outcome).toBe('failed');
    // The account row is already deleted, and the member guard reads it on every request, so the
    // session stops working without the deny-list entry.
    expect(h.account.deleted).toBe(true);
  });

  test('without a device row the account still goes, and that is logged', async () => {
    const h = harness({ step: 5, firstName: 'Ada', hasDevice: false });
    expect((await problemOf(h.save({ step: 'birth_date', birthDate: '2015-01-01' }))).code).toBe(
      'age_gate_blocked',
    );
    expect(h.account.deleted).toBe(true);
    expect(h.lines).toEqual(['under-18 sign-up had no device to block']);
  });

  test('an under-18 date before step 5 is refused, not acted on', async () => {
    const h = harness();
    expect((await problemOf(h.save({ step: 'birth_date', birthDate: '2015-01-01' }))).code).toBe(
      'illegal_state',
    );
    expect(h.account.deleted).toBe(false);
    expect(h.denied).toEqual([]);
  });

  test('an impossible date is a field problem', async () => {
    const h = harness({ step: 5, firstName: 'Ada' });
    const problem = await problemOf(h.save({ step: 'birth_date', birthDate: '1899-12-31' }));
    expect(problem.details.errors?.[0]).toMatchObject({ path: 'birth_date', code: 'out_of_range' });
  });
});

describe('completion (C8)', () => {
  test('needs step 10, the profile and the 4c data; then active once, entitlements cleared', async () => {
    const h = harness();
    await walk(h);
    expect((await problemOf(h.onboarding.complete(CALLER))).code).toBe('onboarding_incomplete');
    h.account.step = 10;
    expect((await problemOf(h.onboarding.complete(CALLER))).code).toBe('onboarding_incomplete');
    h.account.setupDone = true;
    expect(await h.onboarding.complete(CALLER)).toEqual({ status: 'active' });
    expect(h.account).toMatchObject({ status: 'active', completed: 1 });
    expect(h.cleared).toEqual([MEMBER]);
    // Again: the same answer, nothing done twice.
    expect(await h.onboarding.complete(CALLER)).toEqual({ status: 'active' });
    expect(h.account.completed).toBe(1);
    expect(h.cleared).toEqual([MEMBER]);
  });

  test('step 10 without a profile is incomplete', async () => {
    const h = harness({ step: 10, setupDone: true });
    expect((await problemOf(h.onboarding.complete(CALLER))).code).toBe('onboarding_incomplete');
  });

  test('a suspended or missing account is refused', async () => {
    expect(
      (await problemOf(harness({ status: 'suspended' }).onboarding.complete(CALLER))).code,
    ).toBe('illegal_state');
    expect((await problemOf(harness({ deleted: true }).onboarding.complete(CALLER))).code).toBe(
      'illegal_state',
    );
  });

  test('the entitlement cache key is ent:{user_id} [DD §14]', () => {
    expect(entitlementCacheKey(MEMBER)).toBe(`ent:${MEMBER}`);
  });
});

describe('routes', () => {
  const ports = (signedIn: boolean): MemberAuthPorts => ({
    tokens: {
      verify: (token) =>
        Promise.resolve(
          signedIn && token === 'good'
            ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' }
            : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(false) },
    accountStatus: { statusOf: () => Promise.resolve('onboarding') },
  });

  const appWith = (onboarding?: Onboarding, signedIn = true) => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountOnboardingRoutes(v1, {
      guards: createMemberGuards(ports(signedIn)),
      ...(onboarding ? { onboarding } : {}),
    });
    app.route('/', v1);
    return app;
  };

  const call = (
    app: ReturnType<typeof appWith>,
    method: 'PATCH' | 'POST',
    path: string,
    body?: unknown,
    token = 'good',
  ) =>
    // Full paths at each call site, so the freeze scan reads each operation (P-0603).
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const reason = async (res: Response) => ((await res.json()) as { reason: string }).reason;

  test('PATCH saves a step and answers the next one', async () => {
    const h = harness();
    const app = appWith(h.onboarding);
    const res = await call(app, 'PATCH', '/v1/me/onboarding', {
      step: 'name',
      first_name: 'Ada',
      last_name: 'L',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ onboarding_step: 4 });
    for (const body of [
      { step: 'password', password: 'correct horse' },
      { step: 'birth_date', birth_date: ADULT },
      { step: 'gender', gender: 'woman' },
      { step: 'interested_in', interested_in: 'men' },
      { step: 'intention', intention: 'long_term' },
    ]) {
      expect((await call(app, 'PATCH', '/v1/me/onboarding', body)).status).toBe(200);
    }
    expect(h.account.step).toBe(9);
    expect(
      (await call(app, 'PATCH', '/v1/me/onboarding', { step: 'name', first_name: 'Ada' })).status,
    ).toBe(200);
    expect(h.account.lastName).toBeNull();
  });

  test('PATCH refuses unknown steps and bad values', async () => {
    const app = appWith(harness().onboarding);
    for (const body of [
      { step: 'nickname', nickname: 'x' },
      { step: 'gender', gender: 'other' },
      { step: 'birth_date', birth_date: '21/04/1998' },
      { step: 'name', first_name: '' },
      { step: 'name', first_name: 'x'.repeat(41) },
    ]) {
      expect((await call(app, 'PATCH', '/v1/me/onboarding', body)).status).toBe(422);
    }
  });

  test('an under-18 birth date is 403 age_gate_blocked', async () => {
    const res = await call(
      appWith(harness({ step: 5, firstName: 'Ada' }).onboarding),
      'PATCH',
      '/v1/me/onboarding',
      {
        step: 'birth_date',
        birth_date: '2015-06-01',
      },
    );
    expect(res.status).toBe(403);
    expect(await reason(res)).toBe('age_gate_blocked');
  });

  test('complete answers 409 until done, then 200', async () => {
    const h = harness({ step: 10, firstName: 'Ada' });
    const app = appWith(h.onboarding);
    const early = await call(app, 'POST', '/v1/me/onboarding/complete');
    expect(early.status).toBe(409);
    expect(await reason(early)).toBe('onboarding_incomplete');
    h.account.profile = {
      nickname: 'Ada',
      nicknameIsDefault: true,
      birthDate: ADULT,
      birthDateLockedAt: NOW.toISOString(),
      gender: 'woman',
      interestedIn: 'men',
      intention: 'friends',
    };
    h.account.setupDone = true;
    const done = await call(app, 'POST', '/v1/me/onboarding/complete');
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ status: 'active' });
  });

  test('both need a member token', async () => {
    const app = appWith(harness().onboarding, false);
    expect(
      (await call(app, 'PATCH', '/v1/me/onboarding', { step: 'gender', gender: 'man' })).status,
    ).toBe(401);
    expect((await call(app, 'POST', '/v1/me/onboarding/complete', undefined, 'bad')).status).toBe(
      401,
    );
  });

  test('both answer 503 when onboarding is not wired', async () => {
    const app = appWith();
    const patch = await call(app, 'PATCH', '/v1/me/onboarding', { step: 'gender', gender: 'man' });
    expect(patch.status).toBe(503);
    expect(await reason(patch)).toBe('dependency_unavailable');
    expect((await call(app, 'POST', '/v1/me/onboarding/complete')).status).toBe(503);
  });

  // MOD-19-QA-followup-route-coverage-1 (P-0603, TRX-388): both routes against their contracts,
  // every declared status but 500 (the error handler's one test): each body as declared, each
  // problem code one the route declares for its status.
  test('PATCH /v1/me/onboarding: 200, 401, 403, 409, 422, 503 (contract)', async () => {
    const route = onboardingStepRoute;
    await expectContract(
      route,
      await call(appWith(harness().onboarding), 'PATCH', '/v1/me/onboarding', {
        step: 'name',
        first_name: 'Ada',
      }),
      200,
    );
    await expectContract(
      route,
      await call(appWith(harness().onboarding, false), 'PATCH', '/v1/me/onboarding', {
        step: 'gender',
        gender: 'man',
      }),
      401,
    );
    await expectContract(
      route,
      await call(
        appWith(harness({ step: 5, firstName: 'Ada' }).onboarding),
        'PATCH',
        '/v1/me/onboarding',
        {
          step: 'birth_date',
          birth_date: '2015-06-01',
        },
      ),
      403,
    );
    await expectContract(
      route,
      await call(
        appWith(harness({ step: 8, firstName: 'Ada', draft: { birth_date: ADULT } }).onboarding),
        'PATCH',
        '/v1/me/onboarding',
        { step: 'intention', intention: 'friends' },
      ),
      409,
    );
    await expectContract(
      route,
      await call(appWith(harness().onboarding), 'PATCH', '/v1/me/onboarding', {
        step: 'gender',
        gender: 'other',
      }),
      422,
    );
    await expectContract(
      route,
      await call(appWith(), 'PATCH', '/v1/me/onboarding', { step: 'gender', gender: 'man' }),
      503,
    );
  });

  test('POST /v1/me/onboarding/complete: 200, 401, 409, 503 (contract)', async () => {
    const route = onboardingCompleteRoute;
    const h = harness({ step: 10, firstName: 'Ada' });
    await expectContract(
      route,
      await call(appWith(h.onboarding), 'POST', '/v1/me/onboarding/complete'),
      409,
    );
    h.account.profile = {
      nickname: 'Ada',
      nicknameIsDefault: true,
      birthDate: ADULT,
      birthDateLockedAt: NOW.toISOString(),
      gender: 'woman',
      interestedIn: 'men',
      intention: 'friends',
    };
    h.account.setupDone = true;
    await expectContract(
      route,
      await call(appWith(h.onboarding), 'POST', '/v1/me/onboarding/complete'),
      200,
    );
    await expectContract(
      route,
      await call(
        appWith(harness().onboarding),
        'POST',
        '/v1/me/onboarding/complete',
        undefined,
        'bad',
      ),
      401,
    );
    await expectContract(route, await call(appWith(), 'POST', '/v1/me/onboarding/complete'), 503);
  });
});
