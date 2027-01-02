import { describe, expect, test } from 'bun:test';
import type { EntitlementResolver } from '@1minitman/entitlements';
import {
  discoveryDeckRoute,
  likesListRoute,
  matchesListRoute,
  matchViewRoute,
  specProfileRoute,
} from '@1minitman/contracts/routes';
import { createApp } from '../../app';
import { createMemberGuards } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { testAppDeps } from '../../platform/observability/test-support';
import { expectContract } from '../../surfaces/contract-response.test-support';
import type { MatchReader, MatchRow } from './application/match-view';
import {
  createDeck,
  createMatchViews,
  createSpecProfiles,
  type CardPhotoSigner,
  type Likes,
  type SpecConsent,
  type SpecProfileReader,
  type SpecProfileRow,
} from './index';

// P-0618 (TRX-403), the deck's wiring follow-up: the spec profile, the likes list and the match
// views (and, P-0621, TRX-404, the deck itself) mounted on the real member surface (`createApp`), each answer against its contract
// (#596's expectContract): 200, 401 without a token, 403 entitlement, 404, 422 and 503 unwired.
// The services run on fake ports (as their unit tests do); the adapters are tested on PostgreSQL in
// card-ports.integration.test.ts. Every request names its whole path.

const ME = '0190a8a4-0000-7000-8000-000000000618';
const ADA = '0190a8a4-0000-7000-8000-000000000619';
const MATCH_ID = '0190a8a4-0000-7000-8000-00000000061a';
const TOKEN = 'member-token';

/** P-1106: a media id is a UUID in the contract. */
const M_MAIN = '0190a8a4-0000-7000-9000-0000000000a1';
const M_ADA = '0190a8a4-0000-7000-9000-0000000000ad';

const signer: CardPhotoSigner = {
  sign: ({ mediaId }) =>
    Promise.resolve({ url: `https://media.test/${mediaId}`, expiresAt: '2026-12-17T10:00:00Z' }),
};
const consent: SpecConsent = {
  sensitiveSets: () => Promise.resolve(new Map([['faith', 'faith']])),
  hasConsent: () => Promise.resolve(true),
};

const SPEC_ROW: SpecProfileRow = {
  userId: ADA,
  nickname: 'Ada',
  age: 29,
  isVerified: true,
  intention: 'long_term',
  bio: 'Hi',
  incognito: false,
  likedViewerOrMatched: false,
  distanceKm: 7,
};
const specs = (role: string, row: SpecProfileRow | null = SPEC_ROW) => {
  const reader: SpecProfileReader = {
    role: () => Promise.resolve(role),
    profile: () => Promise.resolve(row),
    photoIds: () => Promise.resolve([M_MAIN]),
    interests: () => Promise.resolve(['hiking']),
    sharedSpecKeys: () => Promise.resolve(['smoking:never']),
    config: () => Promise.resolve([5, 10, 25]),
    clip: () => Promise.resolve({ mediaId: 'm-clip', durationMs: 9000 }),
    prompts: () =>
      Promise.resolve([
        {
          id: '0193b3a0-0000-7000-8000-0000000000a1',
          position: 1,
          promptId: 4,
          textKey: 'prompt.weekend',
          kind: 'text' as const,
          text: 'Hiking',
          mediaId: null,
          voiceDurationMs: null,
        },
      ]),
  };
  return createSpecProfiles({
    reader,
    signer,
    consent,
    restrictions: { restrictedFrom: () => Promise.resolve(false) },
  });
};

const MATCH: MatchRow = {
  id: MATCH_ID,
  kind: 'maybe',
  status: 'active',
  introSessionId: null,
  introExpiresAt: '2026-12-18T09:00:00.000Z',
  createdAt: '2026-12-17T09:00:00.000Z',
  introStatus: null,
  decideBy: null,
  other: {
    userId: ADA,
    nickname: 'Ada',
    age: 29,
    isVerified: true,
    mainPhotoMediaId: M_ADA,
    distanceKm: 3,
    sharedSpecs: ['smoking:never'],
    invisible: false,
  },
};
const matches = (role: string, match: MatchRow | null = MATCH) => {
  const reader: MatchReader = {
    role: () => Promise.resolve(role),
    match: () => Promise.resolve(match),
    markSeen: () => Promise.resolve(),
    config: () => Promise.resolve([2, 5, 10]),
    fresh: () => Promise.resolve([]),
  };
  return createMatchViews({
    reader,
    signer,
    consent,
    presence: { present: () => Promise.resolve(new Set([ADA])) },
    badge: { clear: () => Promise.resolve() },
    entitlements: {
      resolve: () => Promise.resolve({ entitlements: { 'intro.one_minute': true } }),
    } as unknown as EntitlementResolver,
  });
};

/** The likes list on a fake: an empty page, or the plan refusal. */
const likes = (refuse: boolean): Likes => ({
  list: () =>
    refuse
      ? Promise.reject(new ProblemError('entitlement', { upsell: 'BL3-Compare' }))
      : Promise.resolve({ items: [], count: 0, next_cursor: null, has_more: false }),
});

/** The deck on fake ports (as deck.test.ts drives it); its adapters are tested on PostgreSQL. */
const deck = (
  opts: { restricted?: boolean; remaining?: number | null; international?: boolean } = {},
) =>
  createDeck({
    candidates: {
      candidates: () =>
        Promise.resolve([
          {
            userId: ADA,
            spotlight: false,
            sharedSpecs: [],
            lastActive: 'today',
            distanceBand: '5',
          },
        ]),
    },
    consent,
    cache: {
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
      keep: () => Promise.resolve(false),
    },
    served: {
      has: () => Promise.resolve(false),
      which: () => Promise.resolve(new Set()),
      add: () => Promise.resolve(),
    },
    reader: {
      localDay: () => Promise.resolve('2026-12-17'),
      paused: () => Promise.resolve(false),
      cityOf: () => Promise.resolve(null),
      filters: () => Promise.resolve({ max_distance_km: 25, age_min: 25, age_max: 40 }),
      cards: (_viewer, ids) =>
        Promise.resolve(
          ids.map((userId) => ({
            userId,
            nickname: 'Ada',
            age: 29,
            isVerified: true,
            mainPhotoMediaId: M_ADA,
            invisible: false,
          })),
        ),
      joinedThisWeek: () => Promise.resolve(0),
      otherMarketOpen: () => Promise.resolve(true),
      waitlistCount: () => Promise.resolve(0),
      config: () => Promise.resolve(null),
    },
    signer,
    presence: { present: () => Promise.resolve(new Set<string>()) },
    restriction: { restrictedFrom: () => Promise.resolve(opts.restricted ?? false) },
    entitlements: { international: () => Promise.resolve(opts.international ?? false) },
    quota: {
      remaining: () => {
        const remaining = opts.remaining === undefined ? 20 : opts.remaining;
        return Promise.resolve({
          used: 5,
          limit: remaining === null ? null : 5 + remaining,
          remaining,
        });
      },
      outstanding: () => Promise.resolve(0),
      capProblem: (_m, used, limit) => Promise.resolve({ upsell: 'B0', used, limit }),
    },
  });

const appWith = (deps: {
  deck?: ReturnType<typeof deck>;
  specs?: ReturnType<typeof specs>;
  likes?: Likes;
  matches?: ReturnType<typeof matches>;
}) => {
  const base = testAppDeps();
  const member = createMemberGuards({
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === TOKEN
            ? { memberId: ME, sessionId: '0190a8a4-0000-7000-8000-00000000061b', clientKind: 'app' }
            : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(true) },
    accountStatus: { statusOf: () => Promise.resolve('active') },
  });
  return createApp({
    ...base,
    surfaces: {
      ...base.surfaces,
      auth: { ...base.surfaces.auth, member },
      ...(deps.deck ? { discoveryDeck: deps.deck } : {}),
      ...(deps.specs ? { discoverySpecProfiles: deps.specs } : {}),
      ...(deps.likes ? { discoveryLikes: deps.likes } : {}),
      ...(deps.matches ? { discoveryMatchViews: deps.matches } : {}),
    },
  });
};
const as = (token: string | null): RequestInit => ({
  headers: token ? { authorization: `Bearer ${token}` } : {},
});

describe('the discovery reads on the member surface against their contracts (P-0618)', () => {
  test('GET /v1/discovery/deck (P-0621): 200, 402 at the cap, 403 entitlement and restricted, 422, 401, 503', async () => {
    const route = discoveryDeckRoute;
    const page = (await expectContract(
      route,
      await appWith({ deck: deck() }).request('/v1/discovery/deck?tab=for_you', as(TOKEN)),
      200,
    )) as { cards: { user_id: string; distance_band: string | null }[] };
    expect(page.cards.map((card) => [card.user_id, card.distance_band])).toEqual([[ADA, '5']]);
    await expectContract(
      route,
      await appWith({ deck: deck({ remaining: 0 }) }).request('/v1/discovery/deck', as(TOKEN)),
      402,
    );
    await expectContract(
      route,
      await appWith({ deck: deck() }).request('/v1/discovery/deck?tab=international', as(TOKEN)),
      403,
    );
    await expectContract(
      route,
      await appWith({ deck: deck({ restricted: true }) }).request('/v1/discovery/deck', as(TOKEN)),
      403,
    );
    // Nearby and New have no rule yet (GAP-MOD07-32/33): the tab is refused; an unknown tab too.
    for (const tab of ['nearby', 'new', 'bogus']) {
      const problem = (await expectContract(
        route,
        await appWith({ deck: deck() }).request(`/v1/discovery/deck?tab=${tab}`, as(TOKEN)),
        422,
      )) as { errors: { path: string; code: string }[] };
      expect(problem.errors.map((error) => [error.path, error.code])).toEqual([
        ['tab', tab === 'bogus' ? 'invalid_format' : 'not_allowed'],
      ]);
    }
    await expectContract(
      route,
      await appWith({ deck: deck() }).request('/v1/discovery/deck', as(null)),
      401,
    );
    await expectContract(route, await appWith({}).request('/v1/discovery/deck', as(TOKEN)), 503);
  });

  test('GET /v1/specs/{userId}: 200, 403 below the full-profile roles, 404, 422, 401, 503', async () => {
    const route = specProfileRoute;
    await expectContract(
      route,
      await appWith({ specs: specs('ACTIVE') }).request(`/v1/specs/${ADA}`, as(TOKEN)),
      200,
    );
    await expectContract(
      route,
      await appWith({ specs: specs('BASIC') }).request(`/v1/specs/${ADA}`, as(TOKEN)),
      403,
    );
    await expectContract(
      route,
      await appWith({ specs: specs('ACTIVE', null) }).request(`/v1/specs/${ADA}`, as(TOKEN)),
      404,
    );
    await expectContract(
      route,
      await appWith({ specs: specs('ACTIVE') }).request('/v1/specs/not-a-uuid', as(TOKEN)),
      422,
    );
    await expectContract(
      route,
      await appWith({ specs: specs('ACTIVE') }).request(`/v1/specs/${ADA}`, as(null)),
      401,
    );
    await expectContract(route, await appWith({}).request(`/v1/specs/${ADA}`, as(TOKEN)), 503);
  });

  test('GET /v1/likes: 200, 403 without the plan, 422 without a direction, 401, 503', async () => {
    const route = likesListRoute;
    await expectContract(
      route,
      await appWith({ likes: likes(false) }).request('/v1/likes?direction=received', as(TOKEN)),
      200,
    );
    await expectContract(
      route,
      await appWith({ likes: likes(true) }).request('/v1/likes?direction=received', as(TOKEN)),
      403,
    );
    await expectContract(
      route,
      await appWith({ likes: likes(false) }).request('/v1/likes', as(TOKEN)),
      422,
    );
    await expectContract(
      route,
      await appWith({ likes: likes(false) }).request('/v1/likes?direction=received', as(null)),
      401,
    );
    await expectContract(
      route,
      await appWith({}).request('/v1/likes?direction=received', as(TOKEN)),
      503,
    );
  });

  test('GET /v1/matches/{id}: 200, 404, 422, 401, 503', async () => {
    const route = matchViewRoute;
    await expectContract(
      route,
      await appWith({ matches: matches('ACTIVE') }).request(`/v1/matches/${MATCH_ID}`, as(TOKEN)),
      200,
    );
    await expectContract(
      route,
      await appWith({ matches: matches('ACTIVE', null) }).request(
        `/v1/matches/${MATCH_ID}`,
        as(TOKEN),
      ),
      404,
    );
    await expectContract(
      route,
      await appWith({ matches: matches('ACTIVE') }).request('/v1/matches/not-a-uuid', as(TOKEN)),
      422,
    );
    await expectContract(
      route,
      await appWith({ matches: matches('ACTIVE') }).request(`/v1/matches/${MATCH_ID}`, as(null)),
      401,
    );
    await expectContract(
      route,
      await appWith({}).request(`/v1/matches/${MATCH_ID}`, as(TOKEN)),
      503,
    );
  });

  test('GET /v1/matches: 200, 401, 503', async () => {
    const route = matchesListRoute;
    const page = (await expectContract(
      route,
      await appWith({ matches: matches('ACTIVE') }).request('/v1/matches', as(TOKEN)),
      200,
    )) as { items: unknown[] };
    expect(page.items).toEqual([]);
    await expectContract(
      route,
      await appWith({ matches: matches('ACTIVE') }).request('/v1/matches', as(null)),
      401,
    );
    await expectContract(route, await appWith({}).request('/v1/matches', as(TOKEN)), 503);
  });
});
