import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  type RateLimitPolicy,
  type RateLimits,
} from '../../platform/rate-limit';
import { answeredCount, createPreferencesService } from './application/preferences';
import type { CountQuery, PreferencesStore, PreferencesTx } from './application/preferences-ports';
import {
  checkAnswers,
  preferenceSetsFor,
  profileSetsFor,
  visibleAnswers,
  type Catalogue,
  type CatalogueSet,
} from './domain/options';
import {
  checkPreferences,
  DEFAULT_PREFERENCES,
  type PreferencesDocument,
} from './domain/preferences';
import { mountPreferencesRoutes } from './http/preferences-routes';

const MEMBER = '0190a000-0000-7000-8000-000000000385';
const SESSION = '0190a000-0000-7000-8000-000000000386';

const set = (key: string, values: Partial<CatalogueSet>, optionKeys: string[]): CatalogueSet => ({
  key,
  labelKey: `set.${key}`,
  questionKey: null,
  sort: 0,
  inProfile: true,
  inPreferences: true,
  multiSelect: false,
  maxSelect: null,
  needsConsent: null,
  premiumOnly: false,
  canBeDealbreaker: true,
  options: new Map(
    optionKeys.map((option, index) => [
      option,
      { id: key.length * 100 + index, preferNotToSay: option === 'prefer_not_to_say' },
    ]),
  ),
  ...values,
});

const catalogue: Catalogue = new Map([
  ['smoking', set('smoking', {}, ['never', 'sometimes', 'prefer_not_to_say'])],
  [
    'languages_spoken',
    set('languages_spoken', { multiSelect: true, maxSelect: 2 }, ['a', 'b', 'c']),
  ],
  [
    'faith',
    set('faith', { needsConsent: 'faith', canBeDealbreaker: false }, [
      'christian',
      'prefer_not_to_say',
    ]),
  ],
  ['drinking', set('drinking', { premiumOnly: true }, ['never', 'socially'])],
  ['pets', set('pets', { inProfile: false, inPreferences: false }, ['dog'])],
]);
const member = { verified: true, consents: new Set(['faith']) };

const problemOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a problem');
};

describe('checkAnswers (rules 4 and 5, TRX-068)', () => {
  test('writes each named set with its option ids; an empty list clears the set', () => {
    expect(
      checkAnswers(
        { smoking: ['never'], languages_spoken: ['a', 'c'], drinking: [] },
        catalogue,
        member,
      ),
    ).toEqual([
      { setKey: 'smoking', optionIds: [700] },
      { setKey: 'languages_spoken', optionIds: [1600, 1602] },
      { setKey: 'drinking', optionIds: [] },
    ]);
  });

  test('field errors: unknown or non-profile sets, foreign or repeated options, too many, prefer-not-to-say alone', () => {
    const problem = problemOf(() =>
      checkAnswers(
        {
          nope: ['x'],
          pets: ['dog'],
          smoking: ['never', 'sometimes'],
          languages_spoken: ['a', 'b', 'c'],
          faith: ['christian', 'christian'],
        },
        catalogue,
        member,
      ),
    );
    expect(problem.code).toBe('validation');
    expect(problem.details.errors?.map((e) => [e.path, e.code])).toEqual([
      ['answers.nope', 'not_allowed'],
      ['answers.pets', 'not_allowed'],
      ['answers.smoking', 'out_of_range'],
      ['answers.languages_spoken', 'out_of_range'],
      ['answers.faith', 'not_allowed'],
    ]);
    const alone = problemOf(() =>
      checkAnswers({ smoking: ['never', 'prefer_not_to_say'] }, catalogue, member),
    );
    expect(alone.details.errors?.[0]).toMatchObject({
      path: 'answers.smoking',
      code: 'not_allowed',
    });
  });

  test('a sensitive set needs its consent; clearing it and "prefer not to say" do not (rule 4)', () => {
    const noConsent = { verified: true, consents: new Set<string>() };
    expect(problemOf(() => checkAnswers({ faith: ['christian'] }, catalogue, noConsent)).code).toBe(
      'consent_missing',
    );
    expect(checkAnswers({ faith: [] }, catalogue, noConsent)).toEqual([
      { setKey: 'faith', optionIds: [] },
    ]);
    expect(checkAnswers({ faith: ['prefer_not_to_say'] }, catalogue, noConsent)).toHaveLength(1);
  });

  test('a premium-only set needs a verified member (TRX-068); clearing it does not', () => {
    const unverified = { verified: false, consents: new Set<string>() };
    const problem = problemOf(() => checkAnswers({ drinking: ['never'] }, catalogue, unverified));
    expect([problem.code, problem.details.entitlement]).toEqual([
      'entitlement',
      'profile.premium_sections',
    ]);
    expect(checkAnswers({ drinking: [] }, catalogue, unverified)).toHaveLength(1);
  });
});

const prefs = (values: Partial<PreferencesDocument> = {}): PreferencesDocument => ({
  ...DEFAULT_PREFERENCES,
  ...values,
});
const languages = new Set(['en', 'yo']);

describe('checkPreferences (TRX-068)', () => {
  test('splits the document into the row, the "open to" options, deal-breakers and languages', () => {
    const write = checkPreferences(
      prefs({
        options: { smoking: ['never', 'sometimes'] },
        dealbreakers: ['smoking'],
        languages: ['yo'],
      }),
      catalogue,
      languages,
      member,
    );
    expect(write.options).toEqual([{ setKey: 'smoking', optionIds: [700, 701] }]);
    expect(write.dealbreakers).toEqual(['smoking']);
    expect(write.languages).toEqual(['yo']);
    expect(write.core).toEqual({
      show_me: 'women',
      age_min: 18,
      age_max: 45,
      max_distance_km: 25,
      intentions: ['long_term', 'long_open_short'],
      verified_only: false,
      active_this_week: true,
      include_international: false,
      open_to_long_distance: false,
      open_to_relocating: false,
      open_when_travelling: false,
    });
  });

  test('field errors: repeated intention, a set not on P3, prefer-not-to-say, a deal-breaker that cannot be one or has no options, unknown or repeated languages', () => {
    const problem = problemOf(() =>
      checkPreferences(
        prefs({
          intentions: ['friends', 'friends'],
          options: { pets: ['dog'], smoking: ['prefer_not_to_say'] },
          dealbreakers: ['faith', 'languages_spoken', 'faith'],
          languages: ['xx', 'en', 'en'],
        }),
        catalogue,
        languages,
        member,
      ),
    );
    expect(problem.details.errors?.map((e) => [e.path, e.code])).toEqual([
      ['intentions', 'not_allowed'],
      ['options.pets', 'not_allowed'],
      ['options.smoking', 'not_allowed'],
      ['dealbreakers', 'not_allowed'],
      ['dealbreakers', 'not_allowed'],
      ['dealbreakers', 'not_allowed'],
      ['languages', 'not_allowed'],
      ['languages', 'not_allowed'],
    ]);
  });

  test('deal-breakers and international need a verified member (TRX-068)', () => {
    const unverified = { verified: false };
    expect(
      problemOf(() =>
        checkPreferences(
          prefs({ options: { smoking: ['never'] }, dealbreakers: ['smoking'] }),
          catalogue,
          languages,
          unverified,
        ),
      ).details.entitlement,
    ).toBe('profile.premium_sections');
    expect(
      problemOf(() =>
        checkPreferences(prefs({ include_international: true }), catalogue, languages, unverified),
      ).details.entitlement,
    ).toBe('discovery.international');
    expect(checkPreferences(prefs(), catalogue, languages, unverified).dealbreakers).toEqual([]);
  });
});

/** A store in memory: records what the service asked for. */
const fakeStore = (saved: PreferencesDocument | null = null, matched = 0) => {
  const calls: {
    counts: CountQuery[];
    strength: number;
    replaced: unknown[];
    steps: string[];
  } = {
    counts: [],
    strength: 0,
    replaced: [],
    steps: [],
  };
  let current = saved;
  const tx: PreferencesTx = {
    catalogue: () => Promise.resolve(catalogue),
    writer: () => Promise.resolve(member),
    knownLanguages: (codes) => Promise.resolve(new Set(codes.filter((c) => languages.has(c)))),
    replaceAnswers: (writes) => {
      calls.replaced.push(writes);
      return Promise.resolve();
    },
    answers: () => Promise.resolve({ smoking: ['never'] }),
    storedStrength: () => Promise.resolve(42),
    writePreferences: (write) => {
      current = {
        ...write.core,
        options: {},
        dealbreakers: write.dealbreakers,
        languages: write.languages,
      };
      return Promise.resolve();
    },
    preferences: () => Promise.resolve(current),
    completeUpgradeSteps: (steps) => {
      calls.steps.push(...steps.map((s) => `${s.flow}:${s.step}`));
      return Promise.resolve();
    },
    dealbreakerOptions: () => Promise.resolve([{ setKey: 'smoking', ids: [700] }]),
    countMatches: (query) => {
      calls.counts.push(query);
      return Promise.resolve(Math.min(matched, query.limit));
    },
    recomputeStrength: () => {
      calls.strength += 1;
      return Promise.resolve({ score: 35 } as never);
    },
  };
  const store: PreferencesStore = { inTransaction: (_id, run) => run(tx) };
  return { store, calls };
};
const entitlements = (values: Record<string, unknown>): EntitlementResolver =>
  ({ resolve: () => Promise.resolve({ entitlements: values }) }) as unknown as EntitlementResolver;

describe('the service', () => {
  test('saveAnswers writes, recomputes strength in the same transaction and answers own answers', async () => {
    const { store, calls } = fakeStore();
    const service = createPreferencesService({
      store,
      entitlements: entitlements({ 'media.photos_max': 3 }),
    });
    expect(await service.saveAnswers(MEMBER, { smoking: ['never'] })).toEqual({
      answers: { smoking: ['never'] },
      profile_strength: 35,
    });
    expect(calls.replaced).toEqual([[{ setKey: 'smoking', optionIds: [700] }]]);
    expect(calls.strength).toBe(1);
    // No premium section answered: P1 is not done (P-0877).
    expect(calls.steps).toEqual([]);
  });

  test('P-0877: answering a premium section completes the Premium flow’s lifestyle step; clearing one does not', async () => {
    const { store, calls } = fakeStore();
    const service = createPreferencesService({ store, entitlements: entitlements({}) });
    await service.saveAnswers(MEMBER, { drinking: [] });
    expect(calls.steps).toEqual([]);
    await service.saveAnswers(MEMBER, { smoking: ['never'], drinking: ['socially'] });
    expect(calls.steps).toEqual(['premium:lifestyle']);
  });

  test('P-0877: saved preferences complete the Premium flow’s preferences step', async () => {
    const { store, calls } = fakeStore();
    const service = createPreferencesService({ store, entitlements: entitlements({}) });
    await service.savePreferences(MEMBER, prefs({ age_min: 25 }));
    expect(calls.steps).toEqual(['premium:preferences']);
  });

  test('a refused answer writes nothing and recomputes nothing', async () => {
    const { store, calls } = fakeStore();
    const service = createPreferencesService({ store, entitlements: entitlements({}) });
    await expect(service.saveAnswers(MEMBER, { nope: ['x'] })).rejects.toBeInstanceOf(ProblemError);
    await Promise.resolve();
    expect(calls.replaced).toEqual([]);
    expect(calls.strength).toBe(0);
  });

  test('savePreferences writes and answers the saved document', async () => {
    const { store } = fakeStore();
    const service = createPreferencesService({ store, entitlements: entitlements({}) });
    expect(
      await service.savePreferences(MEMBER, prefs({ age_min: 25, languages: ['en'] })),
    ).toMatchObject({
      age_min: 25,
      languages: ['en'],
    });
  });

  test('P-1155: a saved document drops the member’s cached deck lists after the write; a refused one does not', async () => {
    const { store } = fakeStore();
    const order: string[] = [];
    const service = createPreferencesService({
      store: {
        inTransaction: (id, run) =>
          store.inTransaction(id, run).then((value) => (order.push('commit'), value)),
      },
      entitlements: entitlements({}),
      deckChanged: (memberId) => (order.push(`deck ${memberId}`), Promise.resolve()),
    });
    await service.savePreferences(MEMBER, prefs({ age_min: 25 }));
    expect(order).toEqual(['commit', `deck ${MEMBER}`]);
    order.length = 0;
    await expect(
      service.savePreferences(MEMBER, prefs({ intentions: ['long_term', 'long_term'] })),
    ).rejects.toBeInstanceOf(ProblemError);
    expect(order).toEqual([]);
    // Answers are not a deck input of the member's own.
    await service.saveAnswers(MEMBER, { smoking: ['never'] });
    expect(order).toEqual(['commit']);
  });

  test('discoveryCount: the defaults with no saved preferences; rounded down to 5s up to 995, then capped with more (GAP-MOD04-09)', async () => {
    const few = fakeStore(null, 12);
    const service = createPreferencesService({ store: few.store, entitlements: entitlements({}) });
    // Rounded down to a multiple of 5 (DISCOVERY_COUNT_STEP).
    expect(await service.discoveryCount(MEMBER)).toEqual({ count: 10, more: false, few: false });
    expect(few.calls.counts[0]).toMatchObject({
      limit: 1000,
      dealbreakers: [],
      international: false,
    });
    expect(few.calls.counts[0]!.preferences.age_max).toBe(45);

    const many = fakeStore(null, 5000);
    const busy = createPreferencesService({ store: many.store, entitlements: entitlements({}) });
    expect(await busy.discoveryCount(MEMBER)).toEqual({ count: 999, more: true, few: false });
    const exact = fakeStore(null, 999);
    expect(
      await createPreferencesService({
        store: exact.store,
        entitlements: entitlements({}),
      }).discoveryCount(MEMBER),
    ).toEqual({ count: 995, more: false, few: false });
  });

  test('answeredCount: 0 is a real zero; 1 to 4 withheld as few; from 5, rounded down to 5s; beyond 999, capped (GAP-MOD07-44)', () => {
    expect(answeredCount(0)).toEqual({ count: 0, more: false, few: false });
    for (const size of [1, 2, 3, 4]) {
      expect(answeredCount(size)).toEqual({ count: 0, more: false, few: true });
    }
    expect(answeredCount(5)).toEqual({ count: 5, more: false, few: false });
    // From the floor up, rounded down to a multiple of 5; the cap keeps 999 with more.
    for (const [size, shown] of [
      [6, 5],
      [9, 5],
      [10, 10],
      [12, 10],
      [13, 10],
      [14, 10],
      [15, 15],
      [999, 995],
    ] as const) {
      expect(answeredCount(size)).toEqual({ count: shown, more: false, few: false });
    }
    expect(answeredCount(1000)).toEqual({ count: 999, more: true, few: false });
  });

  test('a draft goes through the same count: checked like the PUT, nothing written, before deal-breakers (GAP-MOD07-44, GAP-MOD07-45)', async () => {
    const draft = prefs({
      age_max: 30,
      include_international: true,
      options: { smoking: ['never', 'sometimes'] },
      dealbreakers: ['smoking'],
    });
    const without = fakeStore(null, 8);
    const plain = createPreferencesService({
      store: without.store,
      entitlements: entitlements({}),
    });
    expect(await plain.discoveryCount(MEMBER, draft)).toEqual({
      count: 5,
      more: false,
      few: false,
      dealbreakers_applied: false,
    });
    expect(without.calls.counts[0]).toMatchObject({
      limit: 1000,
      dealbreakers: [],
      international: false,
    });
    expect(without.calls.counts[0]!.preferences.age_max).toBe(30);
    // Nothing is saved by a draft.
    expect(await plain.preferences(MEMBER)).toEqual(DEFAULT_PREFERENCES);

    // Even with premium sections held: no deal-breakers at all for a draft, neither its own nor
    // the saved ones (the fake's saved deal-breaker is 700), and the answer says so.
    const holding = fakeStore(null, 8);
    const premium = createPreferencesService({
      store: holding.store,
      entitlements: entitlements({
        'profile.premium_sections': true,
        'discovery.international': true,
      }),
    });
    expect(await premium.discoveryCount(MEMBER, draft)).toMatchObject({
      dealbreakers_applied: false,
    });
    expect(holding.calls.counts[0]).toMatchObject({ dealbreakers: [], international: true });
    // A draft naming none carries no flag; the saved count never does.
    const noneNamed = await premium.discoveryCount(MEMBER, prefs({ age_max: 30 }));
    expect(noneNamed).not.toHaveProperty('dealbreakers_applied');
    expect(await premium.discoveryCount(MEMBER)).not.toHaveProperty('dealbreakers_applied');
    // A draft the PUT refuses is refused alike, before any count.
    const refusing = fakeStore(null, 8);
    const bad = createPreferencesService({ store: refusing.store, entitlements: entitlements({}) });
    let problem: unknown;
    try {
      await bad.discoveryCount(MEMBER, prefs({ languages: ['zz'] }));
    } catch (error) {
      problem = error;
    }
    expect((problem as ProblemError).code).toBe('validation');
    expect(refusing.calls.counts).toEqual([]);
  });

  test('deal-breakers count only with premium sections, international only with the entitlement (TRX-068, TRX-202)', async () => {
    const saved = prefs({ include_international: true, dealbreakers: ['smoking'] });
    const without = fakeStore(saved, 3);
    await createPreferencesService({
      store: without.store,
      entitlements: entitlements({}),
    }).discoveryCount(MEMBER);
    expect(without.calls.counts[0]).toMatchObject({ dealbreakers: [], international: false });

    const holding = fakeStore(saved, 3);
    await createPreferencesService({
      store: holding.store,
      entitlements: entitlements({
        'profile.premium_sections': true,
        'discovery.international': true,
      }),
    }).discoveryCount(MEMBER);
    expect(holding.calls.counts[0]).toMatchObject({
      dealbreakers: [{ setKey: 'smoking', ids: [700] }],
      international: true,
    });
  });
});

const ports: MemberAuthPorts = {
  tokens: {
    verify: (token) =>
      Promise.resolve(
        token === 'good' ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' } : null,
      ),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve('active') },
};

/** `discovery.count` (0215) in memory: `max` a minute per member. */
const countLimits = (max = 30): RateLimits => ({
  policies: {
    get: (key) =>
      key === 'discovery.count'
        ? ({
            key,
            scope: 'account',
            maxRequests: max,
            windowSeconds: 60,
            lockoutSeconds: null,
            algorithm: 'fixed_window',
            isActive: true,
          } as RateLimitPolicy)
        : undefined,
    reload: () => Promise.resolve(),
    loaded: true,
  },
  limiter: createMemoryRateLimiter(),
});

const appWith = (
  service?: ReturnType<typeof createPreferencesService>,
  rateLimits = countLimits(),
) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountPreferencesRoutes(v1, {
    guards: createMemberGuards(ports),
    rateLimits,
    ...(service ? { preferences: service } : {}),
  });
  app.route('/', v1);
  return app;
};
const call = (app: ReturnType<typeof appWith>, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer good' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('the routes', () => {
  const service = () =>
    createPreferencesService({ store: fakeStore(null, 7).store, entitlements: entitlements({}) });

  test('PUT /v1/me/answers answers own answers and strength; a body naming no set is 422', async () => {
    const app = appWith(service());
    const ok = await call(app, 'PUT', '/v1/me/answers', { answers: { smoking: ['never'] } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ answers: { smoking: ['never'] }, profile_strength: 35 });
    expect((await call(app, 'PUT', '/v1/me/answers', { answers: {} })).status).toBe(422);
    expect(
      (await call(app, 'PUT', '/v1/me/answers', { answers: { smoking: ['never'] }, extra: 1 }))
        .status,
    ).toBe(422);
  });

  test('PUT /v1/me/preferences saves the document; ages out of order are 422', async () => {
    const app = appWith(service());
    const ok = await call(app, 'PUT', '/v1/me/preferences', prefs({ age_min: 30 }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ age_min: 30 });
    const bad = await call(app, 'PUT', '/v1/me/preferences', prefs({ age_min: 40, age_max: 30 }));
    expect(bad.status).toBe(422);
  });

  test('GET /v1/discovery/count answers the count; without a service, 503; without a token, 401', async () => {
    const ok = await call(appWith(service()), 'GET', '/v1/discovery/count');
    expect(await ok.json()).toEqual({ count: 5, more: false, few: false });
    expect((await call(appWith(), 'GET', '/v1/discovery/count')).status).toBe(503);
    const anonymous = await appWith(service()).request('/v1/discovery/count');
    expect(anonymous.status).toBe(401);
  });

  test('GET /v1/me/preference-sets answers the sections; without a service, 503; without a token, 401 (P-0779)', async () => {
    const ok = await call(appWith(service()), 'GET', '/v1/me/preference-sets');
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { items: { key: string }[] };
    // This member holds the faith consent, so the consent-gated faith set is listed (the
    // no-consent and withdrawn cases: the unit and integration tests).
    expect(body.items.map((item) => item.key)).toContain('faith');
    expect((await call(appWith(), 'GET', '/v1/me/preference-sets')).status).toBe(503);
    const anonymous = await appWith(service()).request('/v1/me/preference-sets');
    expect(anonymous.status).toBe(401);
  });

  test('GET /v1/me/profile-sets answers the profile sections; without a service, 503; without a token, 401 (P-0925)', async () => {
    const ok = await call(appWith(service()), 'GET', '/v1/me/profile-sets');
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { items: Record<string, unknown>[] };
    // in_profile only (pets is not), faith listed as this member holds its consent.
    expect(body.items.map((item) => item.key).sort()).toEqual([
      'drinking',
      'faith',
      'languages_spoken',
      'smoking',
    ]);
    expect(Object.keys(body.items[0]!).sort()).toEqual([
      'key',
      'label_key',
      'max_select',
      'multi_select',
      'premium_only',
      'question_key',
    ]);
    expect((await call(appWith(), 'GET', '/v1/me/profile-sets')).status).toBe(503);
    expect((await appWith(service()).request('/v1/me/profile-sets')).status).toBe(401);
  });

  test('GET /v1/me/answers answers the saved answers and the stored strength, nothing recomputed (P-0925)', async () => {
    const store = fakeStore();
    const app = appWith(
      createPreferencesService({ store: store.store, entitlements: entitlements({}) }),
    );
    const ok = await call(app, 'GET', '/v1/me/answers');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ answers: { smoking: ['never'] }, profile_strength: 42 });
    expect(store.calls.replaced).toEqual([]);
    expect(store.calls.strength).toBe(0);
    expect((await call(appWith(), 'GET', '/v1/me/answers')).status).toBe(503);
    expect((await appWith(service()).request('/v1/me/answers')).status).toBe(401);
  });

  test('GET /v1/me/preferences answers the saved document, or the defaults (GAP-MOD07-44)', async () => {
    const none = await call(appWith(service()), 'GET', '/v1/me/preferences');
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual(DEFAULT_PREFERENCES);
    const saved = prefs({ age_min: 30, intentions: ['friends'] });
    const app = appWith(
      createPreferencesService({
        store: fakeStore(saved, 7).store,
        entitlements: entitlements({}),
      }),
    );
    expect(await (await call(app, 'GET', '/v1/me/preferences')).json()).toEqual(saved);
  });

  test('POST /v1/discovery/count counts a draft, no-store; an invalid draft is 422 (GAP-MOD07-44)', async () => {
    const app = appWith(service());
    const ok = await call(app, 'POST', '/v1/discovery/count', prefs({ age_min: 30 }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.json()).toEqual({ count: 5, more: false, few: false });
    const bad = await call(app, 'POST', '/v1/discovery/count', prefs({ age_min: 40, age_max: 30 }));
    expect(bad.status).toBe(422);
    expect((await call(appWith(), 'POST', '/v1/discovery/count', prefs())).status).toBe(503);
  });

  test('a pool of 1 to 4 never answers its size on either route (GAP-MOD07-44)', async () => {
    for (const size of [1, 2, 3, 4]) {
      const app = appWith(
        createPreferencesService({
          store: fakeStore(null, size).store,
          entitlements: entitlements({}),
        }),
      );
      for (const answer of [
        await call(app, 'GET', '/v1/discovery/count'),
        await call(app, 'POST', '/v1/discovery/count', prefs()),
      ]) {
        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({ count: 0, more: false, few: true });
      }
    }
  });

  test('above the floor, one matching candidate more does not change either answer (12 and 13 read 10; review of #708)', async () => {
    for (const size of [12, 13]) {
      const app = appWith(
        createPreferencesService({
          store: fakeStore(null, size).store,
          entitlements: entitlements({}),
        }),
      );
      for (const answer of [
        await call(app, 'GET', '/v1/discovery/count'),
        await call(app, 'POST', '/v1/discovery/count', prefs()),
      ]) {
        expect(await answer.json()).toEqual({ count: 10, more: false, few: false });
      }
    }
  });

  test('both counts share discovery.count: past the budget, 429 on either (migration 0215)', async () => {
    const app = appWith(service(), countLimits(3));
    expect((await call(app, 'GET', '/v1/discovery/count')).status).toBe(200);
    expect((await call(app, 'POST', '/v1/discovery/count', prefs())).status).toBe(200);
    expect((await call(app, 'GET', '/v1/discovery/count')).status).toBe(200);
    const refused = await call(app, 'POST', '/v1/discovery/count', prefs());
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { reason: string }).reason).toBe('rate_limited');
    expect((await call(app, 'GET', '/v1/discovery/count')).status).toBe(429);
    // The preferences routes are not counted.
    expect((await call(app, 'GET', '/v1/me/preferences')).status).toBe(200);
  });
});

describe('has_current_consent() (TRX-208)', () => {
  test('no API file calls it: the pool count goes through dealbreaker_match_count() (TRX-252)', () => {
    const root = join(import.meta.dir, '../../..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) files.push(path);
      }
    };
    walk(join(root, 'src'));
    const naming = files
      .filter((path) => readFileSync(path, 'utf8').includes('has_current_consent'))
      .map((path) => relative(root, path));
    // Since migration 0077 the consent check runs inside the guarded definer, so no API file reads
    // another member's consent state at all.
    expect(naming).toEqual([]);
    const store = readFileSync(
      join(root, 'src/modules/member-profile/infrastructure/preferences-store.ts'),
      'utf8',
    );
    expect(store).toContain('dealbreakerMatchCountSql(');
  });
});

describe('preference sets (P-0779)', () => {
  const writer = (consents: string[] = []) => ({ verified: false, consents: new Set(consents) });
  const listed = (consents?: string[]) =>
    preferenceSetsFor(
      new Map([
        ['faith', set('faith', { needsConsent: 'faith', sort: 1 }, ['christian'])],
        ['smoking', set('smoking', { sort: 3 }, ['never'])],
        ['drinking', set('drinking', { sort: 2, canBeDealbreaker: false }, ['never'])],
        ['height', set('height', { inPreferences: false, sort: 0 }, ['tall'])],
      ]),
      writer(consents),
    );

  test('in_preferences only, in catalogue order, with what P3 needs', () => {
    expect(listed()).toEqual([
      {
        key: 'drinking',
        label_key: 'set.drinking',
        question_key: null,
        multi_select: false,
        max_select: null,
        can_be_dealbreaker: false,
        premium_only: false,
      },
      expect.objectContaining({ key: 'smoking', can_be_dealbreaker: true }),
    ]);
  });

  test('a consent-gated set only with that consent granted', () => {
    expect(listed(['faith']).map((s) => s.key)).toEqual(['faith', 'drinking', 'smoking']);
    expect(listed(['genotype']).map((s) => s.key)).toEqual(['drinking', 'smoking']);
  });
});

describe('profile sets and answers read back (P-0925, GAP-MOD04-53)', () => {
  const writer = (consents: string[] = []) => ({ verified: false, consents: new Set(consents) });
  const sets: Catalogue = new Map([
    ['faith', set('faith', { needsConsent: 'faith', sort: 1 }, ['christian'])],
    ['smoking', set('smoking', { sort: 3 }, ['never'])],
    ['drinking', set('drinking', { sort: 2, premiumOnly: true }, ['never'])],
    ['ideal_date', set('ideal_date', { inProfile: false, sort: 0 }, ['walk'])],
  ]);

  test('in_profile only, in catalogue order, without the deal-breaker flag; premium-only listed with its flag', () => {
    expect(profileSetsFor(sets, writer())).toEqual([
      {
        key: 'drinking',
        label_key: 'set.drinking',
        question_key: null,
        multi_select: false,
        max_select: null,
        premium_only: true,
      },
      expect.objectContaining({ key: 'smoking', premium_only: false }),
    ]);
  });

  test('a consent-gated set only with that consent granted', () => {
    expect(profileSetsFor(sets, writer(['faith'])).map((s) => s.key)).toEqual([
      'faith',
      'drinking',
      'smoking',
    ]);
    expect(profileSetsFor(sets, writer(['genotype'])).map((s) => s.key)).toEqual([
      'drinking',
      'smoking',
    ]);
  });

  test('answers: a consent-gated set only while its consent is held; other sets, and sets no longer in the catalogue, as saved', () => {
    const saved = { faith: ['christian'], smoking: ['never'], retired: ['x'] };
    expect(visibleAnswers(saved, sets, writer(['faith']))).toEqual(saved);
    expect(visibleAnswers(saved, sets, writer())).toEqual({
      smoking: ['never'],
      retired: ['x'],
    });
  });
});
