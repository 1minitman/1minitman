import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  canOpenFullProfile,
  createHideList,
  createSpecProfiles,
  incognitoAllows,
  mountHideRoutes,
  mountSpecProfileRoute,
  type CardPhotoSigner,
  type HiddenProfiles,
  type HideList,
  type RestrictionCheck,
  type SpecConsent,
  type SpecProfileReader,
  type SpecProfileRow,
  type SpecProfiles,
} from './index';

// D4 and the hide list (MOD-07-API-05, P-0431; rules 18 and 22; TRX-235): the rules, the services
// against fakes, and the routes.

const VIEWER = '0190a8a4-0000-7000-8000-000000000431';
const TARGET = '0190a8a4-0000-7000-8000-000000000432';

const ROW: SpecProfileRow = {
  userId: TARGET,
  nickname: 'Ada',
  age: 29,
  isVerified: true,
  intention: 'long_term',
  bio: 'Hi',
  incognito: false,
  likedViewerOrMatched: false,
  distanceKm: 7,
};

const reader = (over: Partial<SpecProfileReader> & { row?: SpecProfileRow | null } = {}) => {
  const calls: string[] = [];
  const base: SpecProfileReader = {
    role: () => Promise.resolve('ACTIVE'),
    profile: () => {
      calls.push('profile');
      return Promise.resolve(over.row === undefined ? ROW : over.row);
    },
    photoIds: () => Promise.resolve(['m-main', 'm-unsignable', 'm-2']),
    interests: () => Promise.resolve(['afrobeats', 'hiking']),
    sharedSpecKeys: () => Promise.resolve(['smoking:never', 'faith:christian']),
    config: () => Promise.resolve([5, 10, 25]),
  };
  return { reader: { ...base, ...over }, calls };
};

const signer: CardPhotoSigner = {
  sign: ({ mediaId }) =>
    Promise.resolve(
      mediaId === 'm-unsignable'
        ? null
        : { url: `https://media.test/${mediaId}`, expiresAt: '2026-12-12T10:00:00Z' },
    ),
};

/** `faith` needs consent; the target consents, the viewer only when `viewerConsents`. */
const consent = (viewerConsents: boolean): SpecConsent => ({
  sensitiveSets: () => Promise.resolve(new Map([['faith', 'faith']])),
  hasConsent: (memberId) => Promise.resolve(memberId === TARGET || viewerConsents),
});

const restrictions = (restricted: boolean): RestrictionCheck => ({
  restrictedFrom: (_id, scope) => Promise.resolve(restricted && scope === 'discovery'),
});

const specs = (
  over: { reader?: SpecProfileReader; restricted?: boolean; viewerConsents?: boolean } = {},
) =>
  createSpecProfiles({
    reader: over.reader ?? reader().reader,
    signer,
    consent: consent(over.viewerConsents ?? false),
    restrictions: restrictions(over.restricted ?? false),
  });

const problemOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return null;
  } catch (error) {
    return error as ProblemError;
  }
};

describe('the spec profile rules', () => {
  test('a full profile needs ACTIVE or a paid tier', () => {
    for (const role of ['ACTIVE', 'CLASSIC', 'SUPER']) expect(canOpenFullProfile(role)).toBe(true);
    for (const role of ['BASIC', 'PENDING_REVIEW', ''])
      expect(canOpenFullProfile(role)).toBe(false);
  });

  test('an Incognito member opens only for someone they liked or matched', () => {
    expect(incognitoAllows(false, false)).toBe(true);
    expect(incognitoAllows(true, true)).toBe(true);
    expect(incognitoAllows(true, false)).toBe(false);
  });
});

describe('the spec profile service', () => {
  test('the profile: photos signed in order (one that will not sign left out), interests, a band, sensitive specs only with both consents', async () => {
    expect(await specs().view(VIEWER, TARGET)).toEqual({
      user_id: TARGET,
      nickname: 'Ada',
      age: 29,
      is_verified: true,
      intention: 'long_term',
      photo_urls: ['https://media.test/m-main', 'https://media.test/m-2'],
      interests: ['afrobeats', 'hiking'],
      bio: 'Hi',
      distance_band: '10',
      shared_specs: ['smoking:never'],
    });
    expect((await specs({ viewerConsents: true }).view(VIEWER, TARGET)).shared_specs).toEqual([
      'smoking:never',
      'faith:christian',
    ]);
  });

  test('below the Black Badge, or an unknown viewer: 403 entitlement with the B0 upsell, and the target is never read', async () => {
    for (const role of ['BASIC', 'PENDING_REVIEW', null]) {
      const { reader: r, calls } = reader({ role: () => Promise.resolve(role) });
      const error = await problemOf(() => specs({ reader: r }).view(VIEWER, TARGET));
      expect(error?.code).toBe('entitlement');
      expect(error?.details).toEqual({ upsell: 'B0' });
      expect(calls).toEqual([]);
    }
  });

  test('404 for a target not visible, Incognito and not liked by them, or restricted from discovery', async () => {
    const cases = [
      specs({ reader: reader({ row: null }).reader }),
      specs({ reader: reader({ row: { ...ROW, incognito: true } }).reader }),
      specs({ restricted: true }),
    ];
    for (const service of cases) {
      expect((await problemOf(() => service.view(VIEWER, TARGET)))?.code).toBe('not_found');
    }
    // Incognito, but they liked the viewer: shown.
    const liked = specs({
      reader: reader({ row: { ...ROW, incognito: true, likedViewerOrMatched: true } }).reader,
    });
    expect((await liked.view(VIEWER, TARGET)).user_id).toBe(TARGET);
  });

  test('no distance gives no band', async () => {
    const far = specs({ reader: reader({ row: { ...ROW, distanceKm: null } }).reader });
    expect((await far.view(VIEWER, TARGET)).distance_band).toBeNull();
  });
});

describe('the hide list', () => {
  const store = (hide: 'hidden' | 'missing', unhide: 'shown' | 'missing'): HiddenProfiles => ({
    hide: () => Promise.resolve(hide),
    unhide: () => Promise.resolve(unhide),
  });

  test('hidden and shown again; a member that cannot be hidden or is unknown is 404', async () => {
    await createHideList(store('hidden', 'shown')).hide(VIEWER, TARGET);
    await createHideList(store('hidden', 'shown')).unhide(VIEWER, TARGET);
    const missing = createHideList(store('missing', 'missing'));
    expect((await problemOf(() => missing.hide(VIEWER, TARGET)))?.code).toBe('not_found');
    expect((await problemOf(() => missing.unhide(VIEWER, TARGET)))?.code).toBe('not_found');
  });
});

describe('the D4 routes', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: VIEWER, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  const appWith = (deps: { hideList?: HideList; specs?: SpecProfiles }) => {
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    mountHideRoutes(app, { guards, ...(deps.hideList ? { hideList: deps.hideList } : {}) });
    mountSpecProfileRoute(app, { guards, ...(deps.specs ? { specs: deps.specs } : {}) });
    return app;
  };

  test('hide and unhide answer 204 for the signed-in member and the path id; 404 passes through', async () => {
    const calls: unknown[] = [];
    const hideList: HideList = {
      hide: (viewer, target) => {
        calls.push(['hide', viewer, target]);
        return Promise.resolve();
      },
      unhide: (viewer, target) => {
        calls.push(['unhide', viewer, target]);
        return target === VIEWER
          ? Promise.reject(new ProblemError('not_found'))
          : Promise.resolve();
      },
    };
    const app = appWith({ hideList });
    expect((await app.request(`/v1/specs/${TARGET}/hide`, { method: 'POST' })).status).toBe(204);
    expect((await app.request(`/v1/me/hidden/${TARGET}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/v1/me/hidden/${VIEWER}`, { method: 'DELETE' })).status).toBe(404);
    expect((await app.request('/v1/specs/not-a-uuid/hide', { method: 'POST' })).status).toBe(422);
    expect(calls).toEqual([
      ['hide', VIEWER, TARGET],
      ['unhide', VIEWER, TARGET],
      ['unhide', VIEWER, VIEWER],
    ]);
  });

  test('the profile read, once mounted, answers the service’s profile', async () => {
    const response = await appWith({ specs: specs() }).request(`/v1/specs/${TARGET}`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { user_id: string }).user_id).toBe(TARGET);
  });

  test('without their services the routes answer 503', async () => {
    const app = appWith({});
    expect((await app.request(`/v1/specs/${TARGET}/hide`, { method: 'POST' })).status).toBe(503);
    expect((await app.request(`/v1/me/hidden/${TARGET}`, { method: 'DELETE' })).status).toBe(503);
    expect((await app.request(`/v1/specs/${TARGET}`)).status).toBe(503);
  });
});
