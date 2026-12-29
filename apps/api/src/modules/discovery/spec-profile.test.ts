import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { createCursorCodec } from '../../platform/pagination';
import {
  canOpenFullProfile,
  createHideList,
  createSpecProfiles,
  HIDDEN_LIST,
  incognitoAllows,
  mountHideRoutes,
  mountSpecProfileRoute,
  type CardPhotoSigner,
  type HiddenProfiles,
  type HiddenRow,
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
    photoIds: () => Promise.resolve([M_MAIN, 'm-unsignable', M_2]),
    interests: () => Promise.resolve(['afrobeats', 'hiking']),
    sharedSpecKeys: () => Promise.resolve(['smoking:never', 'faith:christian']),
    config: () => Promise.resolve([5, 10, 25]),
    clip: () => Promise.resolve(null),
    prompts: () => Promise.resolve([]),
  };
  return { reader: { ...base, ...over }, calls };
};

const signer: CardPhotoSigner = {
  sign: ({ mediaId, variant }) =>
    Promise.resolve(
      mediaId === 'm-unsignable'
        ? null
        : {
            url: `https://media.test/${mediaId}${variant ? `/${variant}` : ''}`,
            expiresAt: '2026-12-12T10:00:00Z',
          },
    ),
};

/** P-1106: a media id is a UUID in the contract. */
const M_MAIN = '0190a8a4-0000-7000-9000-0000000000a1';
const M_2 = '0190a8a4-0000-7000-9000-0000000000a2';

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
  test('P-0786: the first shown clip and the approved prompts, signed; a voice answer that will not sign is left out', async () => {
    const { reader: r } = reader({
      clip: () => Promise.resolve({ mediaId: 'm-clip', durationMs: 12_000 }),
      prompts: () =>
        Promise.resolve([
          {
            id: '0193b3a0-0000-7000-8000-0000000000a1',
            position: 1,
            promptId: 4,
            textKey: 'prompt.weekend',
            kind: 'text',
            text: 'Hiking',
            mediaId: null,
            voiceDurationMs: null,
          },
          {
            id: '0193b3a0-0000-7000-8000-0000000000a2',
            position: 2,
            promptId: 7,
            textKey: 'prompt.laugh',
            kind: 'voice',
            text: null,
            mediaId: 'm-voice',
            voiceDurationMs: 6_500,
          },
          {
            id: '0193b3a0-0000-7000-8000-0000000000a3',
            position: 3,
            promptId: 9,
            textKey: 'prompt.song',
            kind: 'voice',
            text: null,
            mediaId: 'm-unsignable',
            voiceDurationMs: 4_000,
          },
        ]),
    });
    const profile = await specs({ reader: r }).view(VIEWER, TARGET);
    expect(profile.clip).toEqual({
      url: 'https://media.test/m-clip',
      url_expires_at: '2026-12-12T10:00:00Z',
      duration_ms: 12_000,
    });
    expect(profile.prompts).toEqual([
      {
        id: '0193b3a0-0000-7000-8000-0000000000a1',
        position: 1,
        prompt_id: 4,
        text_key: 'prompt.weekend',
        kind: 'text',
        text: 'Hiking',
        voice_url: null,
        voice_url_expires_at: null,
        voice_duration_ms: null,
      },
      {
        id: '0193b3a0-0000-7000-8000-0000000000a2',
        position: 2,
        prompt_id: 7,
        text_key: 'prompt.laugh',
        kind: 'voice',
        text: null,
        voice_url: 'https://media.test/m-voice',
        voice_url_expires_at: '2026-12-12T10:00:00Z',
        voice_duration_ms: 6_500,
      },
    ]);
  });

  test('P-0786: a clip that will not sign is null, not an unsigned link', async () => {
    const { reader: r } = reader({
      clip: () => Promise.resolve({ mediaId: 'm-unsignable', durationMs: null }),
    });
    expect((await specs({ reader: r }).view(VIEWER, TARGET)).clip).toBeNull();
  });

  test('the profile: photos signed in order (one that will not sign left out), interests, a band, sensitive specs only with both consents', async () => {
    expect(await specs().view(VIEWER, TARGET)).toEqual({
      user_id: TARGET,
      nickname: 'Ada',
      age: 29,
      is_verified: true,
      intention: 'long_term',
      photo_urls: [`https://media.test/${M_MAIN}`, `https://media.test/${M_2}`],
      // P-1106: in the order of photo_urls, the unsignable one left out of both.
      photo_variants_list: [
        {
          media_id: M_MAIN,
          ...{
            avatar: `https://media.test/${M_MAIN}/avatar`,
            card: `https://media.test/${M_MAIN}/card`,
            full: `https://media.test/${M_MAIN}/full`,
          },
        },
        {
          media_id: M_2,
          ...{
            avatar: `https://media.test/${M_2}/avatar`,
            card: `https://media.test/${M_2}/card`,
            full: `https://media.test/${M_2}/full`,
          },
        },
      ],
      interests: ['afrobeats', 'hiking'],
      bio: 'Hi',
      distance_band: '10',
      shared_specs: ['smoking:never'],
      clip: null,
      prompts: [],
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

  test('P-0775: a profile shown joins the viewer’s served set; one refused is never recorded', async () => {
    const recorded: [string, readonly string[]][] = [];
    const served = {
      record: (memberId: string, ids: readonly string[]) => {
        recorded.push([memberId, ids]);
        return Promise.resolve();
      },
    };
    const shown = createSpecProfiles({
      reader: reader().reader,
      signer,
      consent: consent(false),
      restrictions: restrictions(false),
      served,
    });
    await shown.view(VIEWER, TARGET);
    expect(recorded).toEqual([[VIEWER, [TARGET]]]);
    const hidden = createSpecProfiles({
      reader: reader({ row: null }).reader,
      signer,
      consent: consent(false),
      restrictions: restrictions(false),
      served,
    });
    expect((await problemOf(() => hidden.view(VIEWER, TARGET)))?.code).toBe('not_found');
    expect(recorded).toHaveLength(1);
  });

  test('no distance gives no band', async () => {
    const far = specs({ reader: reader({ row: { ...ROW, distanceKm: null } }).reader });
    expect((await far.view(VIEWER, TARGET)).distance_band).toBeNull();
  });

  test('P-1106: photo_variants_list follows photo_urls; a photo processed before the named sizes keeps its URL with null sizes', async () => {
    const legacy = '0190a8a4-0000-7000-9000-0000000000a3';
    const profiles = createSpecProfiles({
      reader: reader({
        photoIds: () => Promise.resolve([M_2, 'm-unsignable', legacy, M_MAIN]),
      }).reader,
      signer: {
        sign: (input) =>
          input.mediaId === legacy && input.variant ? Promise.resolve(null) : signer.sign(input),
      },
      consent: consent(false),
      restrictions: restrictions(false),
    });
    const profile = await profiles.view(VIEWER, TARGET);
    expect(profile.photo_urls).toEqual([
      `https://media.test/${M_2}`,
      `https://media.test/${legacy}`,
      `https://media.test/${M_MAIN}`,
    ]);
    expect(profile.photo_variants_list).toEqual([
      {
        media_id: M_2,
        avatar: `https://media.test/${M_2}/avatar`,
        card: `https://media.test/${M_2}/card`,
        full: `https://media.test/${M_2}/full`,
      },
      { media_id: legacy, avatar: null, card: null, full: null },
      {
        media_id: M_MAIN,
        avatar: `https://media.test/${M_MAIN}/avatar`,
        card: `https://media.test/${M_MAIN}/card`,
        full: `https://media.test/${M_MAIN}/full`,
      },
    ]);
  });
});

const hiddenCodec = () => createCursorCodec({ ...HIDDEN_LIST, kind: 'timestamp' });

describe('the hide list', () => {
  const store = (
    hide: 'hidden' | 'missing',
    unhide: 'shown' | 'missing',
    listed: HiddenRow[] = [],
    asked: unknown[] = [],
  ): HiddenProfiles => ({
    hide: () => Promise.resolve(hide),
    unhide: () => Promise.resolve(unhide),
    list: (viewer, input) => {
      asked.push([viewer, input]);
      return Promise.resolve(listed.slice(0, input.limit));
    },
  });
  const plain = { codec: hiddenCodec() };

  test('hidden and shown again; a member that cannot be hidden or is unknown is 404', async () => {
    await createHideList(store('hidden', 'shown'), plain).hide(VIEWER, TARGET);
    await createHideList(store('hidden', 'shown'), plain).unhide(VIEWER, TARGET);
    const missing = createHideList(store('missing', 'missing'), plain);
    expect((await problemOf(() => missing.hide(VIEWER, TARGET)))?.code).toBe('not_found');
    expect((await problemOf(() => missing.unhide(VIEWER, TARGET)))?.code).toBe('not_found');
  });

  const row = (n: number, over: Partial<HiddenRow> = {}): HiddenRow => ({
    userId: `0190a8a4-0000-7000-8000-00000000075${n}`,
    hiddenAt: `2026-12-2${n}T10:00:00.000Z`,
    key: String(1_766_000_000_000_000 - n),
    nickname: `Hid${n}`,
    mainPhotoMediaId: `0190a8a4-0000-7000-8000-0000000007a${n}`,
    ...over,
  });

  test('GET /v1/me/hidden (P-0752): a page, newest first as stored, the next cursor from its last row', async () => {
    const asked: unknown[] = [];
    const rows = [row(1), row(2), row(3)];
    const signed: unknown[] = [];
    const list = createHideList(store('hidden', 'shown', rows, asked), {
      codec: hiddenCodec(),
      signer: {
        sign: (input) => {
          signed.push(input);
          return input.mediaId.endsWith('a2')
            ? Promise.reject(new Error('no rendition'))
            : Promise.resolve({
                url: `https://v/${input.mediaId}`,
                expiresAt: '2099-01-01T00:00:00.000Z',
              });
        },
      },
    });
    const page = await list.list(VIEWER, { limit: 2 });
    // One more than the page is read, to know whether there is more.
    expect(asked).toEqual([[VIEWER, { cursor: null, limit: 3 }]]);
    expect(page.items).toEqual([
      {
        user_id: rows[0]!.userId,
        nickname: 'Hid1',
        photo_url: `https://v/${rows[0]!.mainPhotoMediaId}`,
        photo_url_expires_at: '2099-01-01T00:00:00.000Z',
        hidden_at: rows[0]!.hiddenAt,
      },
      // A photo that will not sign is left out.
      {
        user_id: rows[1]!.userId,
        nickname: 'Hid2',
        photo_url: null,
        photo_url_expires_at: null,
        hidden_at: rows[1]!.hiddenAt,
      },
    ]);
    expect(page.has_more).toBe(true);
    // The cursor carries the last row's key and id, and reads back as the store's position.
    const next = await list.list(VIEWER, { limit: 2, cursor: page.next_cursor! });
    expect(asked.at(-1)).toEqual([
      VIEWER,
      { cursor: { key: rows[1]!.key, id: rows[1]!.userId }, limit: 3 },
    ]);
    expect(next.items).toHaveLength(2);
    // Someone no longer shown: nickname and photo null, the row kept; no signer: no photo.
    const gone = await createHideList(
      store('hidden', 'shown', [row(4, { nickname: null, mainPhotoMediaId: null })]),
      plain,
    ).list(VIEWER, { limit: 20 });
    expect(gone).toMatchObject({
      items: [{ nickname: null, photo_url: null, photo_url_expires_at: null }],
      next_cursor: null,
      has_more: false,
    });
    // A cursor from another list is refused, never queried.
    const other = createCursorCodec({
      list: 'member.blocked',
      sort: 'created_at:desc',
      kind: 'timestamp',
    });
    const foreign = other.encode({ key: rows[0]!.key, id: rows[0]!.userId, toward: 'next' });
    expect((await problemOf(() => list.list(VIEWER, { limit: 2, cursor: foreign })))?.code).toBe(
      'validation',
    );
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
      list: () =>
        Promise.resolve({ items: [], next_cursor: null, prev_cursor: null, has_more: false }),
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

  test('GET /v1/me/hidden answers the signed-in member’s page; the limit is validated', async () => {
    const asked: unknown[] = [];
    const hideList: HideList = {
      hide: () => Promise.resolve(),
      unhide: () => Promise.resolve(),
      list: (viewer, query) => {
        asked.push([viewer, query]);
        return Promise.resolve({
          items: [],
          next_cursor: null,
          prev_cursor: null,
          has_more: false,
        });
      },
    };
    const app = appWith({ hideList });
    const res = await app.request('/v1/me/hidden?limit=50');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    });
    expect(asked).toEqual([[VIEWER, { limit: 50 }]]);
    expect((await app.request('/v1/me/hidden?limit=7')).status).toBe(422);
    expect((await appWith({}).request('/v1/me/hidden')).status).toBe(503);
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
