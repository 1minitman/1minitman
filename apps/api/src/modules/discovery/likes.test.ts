import { describe, expect, test } from 'bun:test';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createLikes,
  createLikesSettings,
  createMatchViews,
  decodeLikesCursor,
  encodeLikesCursor,
  LIKES_PAGE_SIZE,
  mountLikesListRoute,
  mountLikesRoutes,
  mountMatchViewRoute,
  parseKinds,
  type CardPhotoSigner,
  type LikeRow,
  type Likes,
  type LikesReader,
  type LikesSettings,
  type MatchReader,
  type MatchRow,
  type MatchViews,
  type SpecConsent,
  type UnreadBadge,
} from './index';
import {
  decodeMatchCursor,
  encodeMatchCursor,
  FRESH_PAGE_SIZE,
  type MatchCursor,
} from './domain/matches';

// Likes, the filter and the match read (MOD-07-API-06, P-0432; rules 19–21; TRX-246): the rules,
// the services against fakes, and the routes.

const ME = '0190a8a4-0000-7000-8000-000000000441';
const ADA = '0190a8a4-0000-7000-8000-000000000442';
const BO = '0190a8a4-0000-7000-8000-000000000443';

/** P-1106: a media id is a UUID in the contract. */
const M_ADA = '0190a8a4-0000-7000-9000-0000000000ad';

const entitled = (set: Record<string, boolean>): EntitlementResolver => ({
  resolve: () => Promise.resolve({ entitlements: set } as never),
});

const ROWS: LikeRow[] = [
  {
    userId: ADA,
    nickname: 'Ada',
    age: 29,
    mainPhotoMediaId: M_ADA,
    kind: 'like',
    createdAt: '2026-12-12T09:00:00.000Z',
    reactionId: 'r-ada',
  },
  {
    userId: BO,
    nickname: 'Bo',
    age: 31,
    mainPhotoMediaId: null,
    kind: 'direct',
    createdAt: '2026-12-12T08:00:00.000Z',
    reactionId: null,
  },
];

const fakeReader = (opts: { total?: number; saved?: LikesReader['savedFilter'] } = {}) => {
  const calls: unknown[] = [];
  const reader: LikesReader = {
    savedFilter: opts.saved ?? (() => Promise.resolve(null)),
    received: (id, page) => {
      calls.push(['received', id, page]);
      return Promise.resolve({ rows: ROWS, total: opts.total ?? ROWS.length });
    },
    sent: (id, page) => {
      calls.push(['sent', id, page]);
      return Promise.resolve({ rows: [ROWS[0]!], total: 1 });
    },
    markSeen: (id, ids) => {
      calls.push(['seen', id, [...ids]]);
      return Promise.resolve();
    },
    summary: () => Promise.resolve({ new_likes: 2, counts: { like: 1, somewhat: 0, direct: 1 } }),
    saveFilter: (id, filter) => {
      calls.push(['save', id, filter]);
      return Promise.resolve();
    },
  };
  return { reader, calls };
};

const signer: CardPhotoSigner = {
  sign: ({ mediaId, variant }) =>
    Promise.resolve(
      mediaId === 'm-none'
        ? null
        : { url: `https://media.test/${mediaId}${variant ? `/${variant}` : ''}`, expiresAt: 'x' },
    ),
};

/** P-1106: a photo processed before the named sizes: the main rendition signs, no size does. */
const legacySigner: CardPhotoSigner = {
  sign: ({ mediaId, variant }) =>
    Promise.resolve(variant ? null : { url: `https://media.test/${mediaId}`, expiresAt: 'x' }),
};

const badge = (fail = false) => {
  const cleared: string[] = [];
  const store: UnreadBadge = {
    clear: (id) => {
      cleared.push(id);
      return fail ? Promise.reject(new Error('redis down')) : Promise.resolve();
    },
  };
  return { store, cleared };
};

const problemOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return null;
  } catch (error) {
    return error as ProblemError;
  }
};

describe('the likes rules', () => {
  test('kinds parse to the catalogue order, once each', () => {
    expect(parseKinds('direct,like,like')).toEqual(['like', 'direct']);
  });

  test('a cursor round-trips; anything else is not a cursor', () => {
    expect(decodeLikesCursor(encodeLikesCursor(40))).toBe(40);
    expect(decodeLikesCursor('garbage')).toBeNull();
    expect(decodeLikesCursor(Buffer.from('o:-1').toString('base64url'))).toBeNull();
  });
});

describe('the likes list', () => {
  test('with likes.see_who: names and photos; the received reactions shown are marked seen and the badge cleared', async () => {
    const { reader, calls } = fakeReader();
    const b = badge();
    const likes = createLikes({
      reader,
      signer,
      entitlements: entitled({ 'likes.see_who': true }),
      badge: b.store,
    });
    const page = await likes.list(ME, { direction: 'received' });
    expect(page).toEqual({
      items: [
        {
          blurred: false,
          user_id: ADA,
          nickname: 'Ada',
          age: 29,
          photo_url: `https://media.test/${M_ADA}`,
          photo_media_id: M_ADA,
          photo_variants: {
            avatar: `https://media.test/${M_ADA}/avatar`,
            card: `https://media.test/${M_ADA}/card`,
            full: `https://media.test/${M_ADA}/full`,
          },
          kind: 'like',
          created_at: '2026-12-12T09:00:00.000Z',
        },
        {
          blurred: false,
          user_id: BO,
          nickname: 'Bo',
          age: 31,
          photo_url: null,
          photo_media_id: null,
          photo_variants: null,
          kind: 'direct',
          created_at: '2026-12-12T08:00:00.000Z',
        },
      ],
      count: 2,
      next_cursor: null,
      has_more: false,
    });
    expect(calls).toEqual([
      [
        'received',
        ME,
        { sort: 'new', kinds: ['like', 'somewhat', 'direct'], offset: 0, limit: LIKES_PAGE_SIZE },
      ],
      ['seen', ME, ['r-ada']],
    ]);
    expect(b.cleared).toEqual([ME]);
  });

  test('P-0775: received likes shown with their identity join the served set; blurred and sent ones never do', async () => {
    const recorded: [string, readonly string[]][] = [];
    const served = {
      record: (memberId: string, ids: readonly string[]) => {
        recorded.push([memberId, ids]);
        return Promise.resolve();
      },
    };
    const make = (entitlements: ReturnType<typeof entitled>) =>
      createLikes({
        reader: fakeReader().reader,
        signer,
        entitlements,
        badge: badge().store,
        served,
      });
    await make(entitled({ 'likes.see_who': true })).list(ME, { direction: 'received' });
    expect(recorded).toEqual([[ME, [ADA, BO]]]);
    await make(entitled({})).list(ME, { direction: 'received' });
    await make(entitled({ 'likes.see_who': true })).list(ME, { direction: 'sent' });
    expect(recorded).toHaveLength(1);
  });

  test('without likes.see_who: kind, time and no image; never an identity (GAP-MOD07-31)', async () => {
    const likes = createLikes({
      reader: fakeReader().reader,
      signer,
      entitlements: entitled({}),
      badge: badge().store,
    });
    const page = await likes.list(ME, { direction: 'received' });
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual([
        'blurred',
        'blurred_photo_url',
        'created_at',
        'kind',
      ]);
      expect(item).toMatchObject({ blurred: true, blurred_photo_url: null });
    }
    expect(JSON.stringify(page)).not.toContain(ADA);
  });

  test('sort and kinds need likes.sort_filter (403, upsell Premium); with it the saved filter fills what is not asked', async () => {
    const plain = createLikes({
      reader: fakeReader().reader,
      signer,
      entitlements: entitled({ 'likes.see_who': true }),
      badge: badge().store,
    });
    for (const query of [{ sort: 'near' as const }, { kinds: 'like' }]) {
      const error = await problemOf(() => plain.list(ME, { direction: 'received', ...query }));
      expect(error?.code).toBe('entitlement');
      expect(error?.details).toEqual({
        entitlement: 'likes.sort_filter',
        upsell: 'D15?plan=premium',
      });
    }
    const { reader, calls } = fakeReader({
      saved: () => Promise.resolve({ sort: 'specs', kinds: ['somewhat'] }),
    });
    const premium = createLikes({
      reader,
      signer,
      entitlements: entitled({ 'likes.sort_filter': true }),
      badge: badge().store,
    });
    await premium.list(ME, { direction: 'received' });
    await premium.list(ME, { direction: 'received', kinds: 'direct' });
    await premium.list(ME, { direction: 'received', sort: 'near' });
    const asked = calls
      .filter((c) => (c as unknown[])[0] === 'received')
      .map((c) => (c as unknown[])[2]);
    expect(asked).toMatchObject([
      { sort: 'specs', kinds: ['somewhat'] },
      { sort: 'specs', kinds: ['direct'] },
      { sort: 'near', kinds: ['somewhat'] },
    ]);
  });
  test('a saved filter is ignored once likes.sort_filter has lapsed: the defaults apply and the saved one is not read', async () => {
    let read = 0;
    const { reader, calls } = fakeReader({
      saved: () => {
        read += 1;
        return Promise.resolve({ sort: 'specs', kinds: ['direct'] });
      },
    });
    const lapsed = createLikes({
      reader,
      signer,
      entitlements: entitled({ 'likes.see_who': true }),
      badge: badge().store,
    });
    await lapsed.list(ME, { direction: 'received' });
    expect(read).toBe(0);
    expect((calls[0] as unknown[])[2]).toMatchObject({
      sort: 'new',
      kinds: ['like', 'somewhat', 'direct'],
    });
  });

  test('the cursor carries on across pages and stops at the end', async () => {
    const { reader, calls } = fakeReader({ total: 5 });
    const likes = createLikes({ reader, signer, entitlements: entitled({}), badge: badge().store });
    const first = await likes.list(ME, { direction: 'received' });
    const second = await likes.list(ME, { direction: 'received', cursor: first.next_cursor! });
    expect(decodeLikesCursor(second.next_cursor!)).toBe(4);
    const third = await likes.list(ME, { direction: 'received', cursor: second.next_cursor! });
    // Rows 4 and 5 of 5 (the fake returns two rows a page): this page reaches the end.
    expect(third).toMatchObject({ next_cursor: null, has_more: false, count: 5 });
    const offsets = calls
      .filter((c) => (c as unknown[])[0] === 'received')
      .map((c) => ((c as unknown[])[2] as { offset: number }).offset);
    expect(offsets).toEqual([0, 2, 4]);
  });

  test('a page cursor: more rows give a next cursor; an unknown cursor is 422', async () => {
    const { reader, calls } = fakeReader({ total: 45 });
    const likes = createLikes({
      reader,
      signer,
      entitlements: entitled({}),
      badge: badge().store,
    });
    const first = await likes.list(ME, { direction: 'received' });
    expect(first.has_more).toBe(true);
    expect(decodeLikesCursor(first.next_cursor!)).toBe(2);
    await likes.list(ME, { direction: 'received', cursor: first.next_cursor! });
    expect((calls.at(-2) as unknown[])[2]).toMatchObject({ offset: 2 });
    const error = await problemOf(() =>
      likes.list(ME, { direction: 'received', cursor: 'garbage' }),
    );
    expect(error?.code).toBe('validation');
  });

  test('sent likes: named, nothing marked seen, the badge left alone', async () => {
    const { reader, calls } = fakeReader();
    const b = badge();
    const likes = createLikes({ reader, signer, entitlements: entitled({}), badge: b.store });
    const page = await likes.list(ME, { direction: 'sent' });
    expect(page.items).toEqual([expect.objectContaining({ blurred: false, user_id: ADA })]);
    expect(calls).toEqual([['sent', ME, { offset: 0, limit: LIKES_PAGE_SIZE }]]);
    expect(b.cleared).toEqual([]);
  });

  test('a failing badge clear is reported and the page still answers; no reactions shown, none marked', async () => {
    const errors: unknown[] = [];
    const { reader, calls } = fakeReader();
    const empty: LikesReader = {
      ...reader,
      received: () => Promise.resolve({ rows: [ROWS[1]!], total: 1 }),
    };
    const likes = createLikes({
      reader: empty,
      signer,
      entitlements: entitled({}),
      badge: badge(true).store,
      onBadgeError: (error) => errors.push(error),
    });
    expect((await likes.list(ME, { direction: 'received' })).count).toBe(1);
    expect(errors).toHaveLength(1);
    expect(calls).toEqual([]);
    const silent = createLikes({
      reader: empty,
      signer,
      entitlements: entitled({}),
      badge: badge(true).store,
    });
    expect((await silent.list(ME, { direction: 'received' })).count).toBe(1);
  });

  test('P-1106: with a one-check signer, each photo is signed once with its sizes, never by sign()', async () => {
    const asked: string[] = [];
    const oneCheck: CardPhotoSigner = {
      sign: () => Promise.reject(new Error('sign() is not used when signWithVariants exists')),
      signWithVariants: ({ mediaId }) => {
        asked.push(mediaId);
        return Promise.resolve({
          main: { url: `https://media.test/${mediaId}`, expiresAt: 'x' },
          variants: { avatar: 'https://media.test/a', card: null, full: 'https://media.test/f' },
        });
      },
    };
    const likes = createLikes({
      reader: fakeReader().reader,
      signer: oneCheck,
      entitlements: entitled({ 'likes.see_who': true }),
      badge: badge().store,
    });
    const page = await likes.list(ME, { direction: 'received' });
    expect(asked).toEqual([M_ADA]);
    expect(page.items[0]).toMatchObject({
      photo_url: `https://media.test/${M_ADA}`,
      photo_media_id: M_ADA,
      photo_variants: { avatar: 'https://media.test/a', card: null, full: 'https://media.test/f' },
    });
    const none = createLikes({
      reader: fakeReader().reader,
      signer: { ...oneCheck, signWithVariants: () => Promise.resolve(null) },
      entitlements: entitled({ 'likes.see_who': true }),
      badge: badge().store,
    });
    expect((await none.list(ME, { direction: 'received' })).items[0]).toMatchObject({
      photo_url: null,
      photo_media_id: null,
      photo_variants: null,
    });
  });

  test('P-1106: a like whose photo was processed before the named sizes keeps its photo_url, with its media id and null sizes; no photo, all null', async () => {
    const likes = createLikes({
      reader: fakeReader().reader,
      signer: legacySigner,
      entitlements: entitled({ 'likes.see_who': true }),
      badge: badge().store,
    });
    const page = await likes.list(ME, { direction: 'received' });
    expect(page.items[0]).toMatchObject({
      photo_url: `https://media.test/${M_ADA}`,
      photo_media_id: M_ADA,
      photo_variants: { avatar: null, card: null, full: null },
    });
    expect(page.items[1]).toMatchObject({
      photo_url: null,
      photo_media_id: null,
      photo_variants: null,
    });
  });
});

describe('the likes settings', () => {
  test('the summary is everyone’s; saving the filter needs likes.sort_filter', async () => {
    const { reader, calls } = fakeReader();
    const free = createLikesSettings({ reader, entitlements: entitled({}) });
    expect(await free.summary(ME)).toEqual({
      new_likes: 2,
      counts: { like: 1, somewhat: 0, direct: 1 },
    });
    expect(
      (await problemOf(() => free.saveFilter(ME, { sort: 'new', kinds: ['like'] })))?.code,
    ).toBe('entitlement');
    const premium = createLikesSettings({
      reader,
      entitlements: entitled({ 'likes.sort_filter': true }),
    });
    expect(await premium.saveFilter(ME, { sort: 'near', kinds: ['like'] })).toEqual({
      sort: 'near',
      kinds: ['like'],
    });
    expect(calls).toEqual([['save', ME, { sort: 'near', kinds: ['like'] }]]);
  });
});

describe('the match read', () => {
  const MATCH: MatchRow = {
    id: 'mt-1',
    kind: 'maybe',
    status: 'active',
    introSessionId: null,
    introExpiresAt: '2026-12-13T09:00:00.000Z',
    createdAt: '2026-12-12T09:00:00.000Z',
    introStatus: null,
    decideBy: null,
    other: {
      userId: ADA,
      nickname: 'Ada',
      age: 29,
      isVerified: true,
      mainPhotoMediaId: M_ADA,
      distanceKm: 3,
      sharedSpecs: ['smoking:never', 'faith:christian'],
      invisible: false,
    },
  };
  const consent: SpecConsent = {
    sensitiveSets: () => Promise.resolve(new Map([['faith', 'faith']])),
    hasConsent: (id) => Promise.resolve(id === ADA),
  };
  const matchReader = (over: Partial<MatchReader> = {}) => {
    const seen: string[] = [];
    const reader: MatchReader = {
      role: () => Promise.resolve('ACTIVE'),
      match: () => Promise.resolve(MATCH),
      markSeen: (_id, matchId) => {
        seen.push(matchId);
        return Promise.resolve();
      },
      config: () => Promise.resolve([2, 5, 10]),
      fresh: () => Promise.resolve([]),
      ...over,
    };
    return { reader, seen };
  };
  /** The resolver the list asks: `intro` is `intro.one_minute`, whatever the role. */
  const resolver = (intro: boolean) =>
    ({
      resolve: () => Promise.resolve({ entitlements: { 'intro.one_minute': intro } }),
    }) as unknown as EntitlementResolver;
  const views = (reader: MatchReader, present: string[] = [ADA], fail = false, intro = true) =>
    createMatchViews({
      reader,
      signer,
      consent,
      presence: { present: () => Promise.resolve(new Set(present)) },
      badge: badge(fail).store,
      entitlements: resolver(intro),
    });

  test('the match and the other member’s card; the read marks it seen', async () => {
    const { reader, seen } = matchReader();
    expect(await views(reader).view(ME, 'mt-1')).toEqual({
      id: 'mt-1',
      kind: 'maybe',
      status: 'active',
      intro_session_id: null,
      intro_expires_at: '2026-12-13T09:00:00.000Z',
      created_at: '2026-12-12T09:00:00.000Z',
      intro_status: null,
      decide_by: null,
      other: {
        user_id: ADA,
        nickname: 'Ada',
        age: 29,
        is_verified: true,
        photo_url: `https://media.test/${M_ADA}`,
        photo_media_id: M_ADA,
        photo_variants: {
          avatar: `https://media.test/${M_ADA}/avatar`,
          card: `https://media.test/${M_ADA}/card`,
          full: `https://media.test/${M_ADA}/full`,
        },
        distance_band: '5',
        shared_specs: ['smoking:never'],
        active_now: true,
      },
    });
    expect(seen).toEqual(['mt-1']);
  });

  test('MOD-08-API-02: the intro session’s status and choice deadline are on the single read', async () => {
    const { reader } = matchReader({
      match: () =>
        Promise.resolve({
          ...MATCH,
          introSessionId: 's-1',
          introStatus: 'ended',
          decideBy: '2026-12-13T10:00:00.000Z',
        }),
    });
    expect(await views(reader).view(ME, 'mt-1')).toMatchObject({
      intro_session_id: 's-1',
      intro_status: 'ended',
      decide_by: '2026-12-13T10:00:00.000Z',
    });
  });

  test('MOD-08-API-02: fresh matches page newest first with a cursor, mark nothing seen, and need the intro', async () => {
    const rows = Array.from({ length: FRESH_PAGE_SIZE + 1 }, (_, i) => ({
      ...MATCH,
      id: `0190a000-0000-7000-8000-${String(100 - i).padStart(12, '0')}`,
      createdAt: new Date(Date.UTC(2026, 11, 12, 9, 0, 0) - i * 60_000).toISOString(),
      introStatus: 'waiting',
    }));
    const asked: (MatchCursor | null)[] = [];
    const { reader, seen } = matchReader({
      fresh: (_m, after, limit) => {
        asked.push(after);
        return Promise.resolve(
          after ? rows.slice(FRESH_PAGE_SIZE, FRESH_PAGE_SIZE + limit) : rows.slice(0, limit),
        );
      },
    });
    const first = await views(reader).fresh(ME);
    expect(first.items).toHaveLength(FRESH_PAGE_SIZE);
    expect(first.items[0]).toMatchObject({
      id: rows[0]!.id,
      intro_status: 'waiting',
      other: { user_id: ADA },
    });
    expect(first.has_more).toBe(true);
    const last = rows[FRESH_PAGE_SIZE - 1]!;
    expect(decodeMatchCursor(first.next_cursor!)).toEqual({
      createdAt: last.createdAt,
      id: last.id,
    });
    const second = await views(reader).fresh(ME, first.next_cursor!);
    expect(second.items.map((item) => item.id)).toEqual([rows[FRESH_PAGE_SIZE]!.id]);
    expect(second).toMatchObject({ has_more: false, next_cursor: null });
    expect(asked).toEqual([null, { createdAt: last.createdAt, id: last.id }]);
    // Exactly one page: no more, no cursor.
    const exact = matchReader({ fresh: () => Promise.resolve(rows.slice(0, FRESH_PAGE_SIZE)) });
    expect(await views(exact.reader).fresh(ME)).toMatchObject({
      has_more: false,
      next_cursor: null,
    });
    expect(seen).toEqual([]);
    // The resolver decides, not the role: a BASIC member the resolver grants the intro gets the
    // list (reviewer, #451); one it does not gets 403.
    const basic = matchReader({ role: () => Promise.resolve('BASIC') });
    expect((await views(basic.reader).fresh(ME)).items).toHaveLength(0);
    await expect(views(basic.reader, [ADA], false, false).fresh(ME)).rejects.toMatchObject({
      code: 'entitlement',
      details: { entitlement: 'intro.one_minute', upsell: 'B0' },
    });
    await expect(views(reader).fresh(ME, 'not-a-cursor')).rejects.toMatchObject({
      code: 'validation',
    });
  });

  test('the match cursor: our own format only', () => {
    const cursor = {
      createdAt: '2026-12-12T09:00:00.000Z',
      id: '0190a000-0000-7000-8000-000000000001',
    };
    expect(decodeMatchCursor(encodeMatchCursor(cursor))).toEqual(cursor);
    expect(
      decodeMatchCursor(
        Buffer.from('m:yesterday|0190a000-0000-7000-8000-000000000001').toString('base64url'),
      ),
    ).toBeNull();
    expect(
      decodeMatchCursor(Buffer.from('m:2026-12-12T09:00:00Z|not-a-uuid').toString('base64url')),
    ).toBeNull();
    expect(decodeMatchCursor(Buffer.from('o:5').toString('base64url'))).toBeNull();
  });

  test('an invisible member is never active now; a photo that will not sign is null; a failing badge clear does not fail the read', async () => {
    const { reader } = matchReader({
      match: () =>
        Promise.resolve({
          ...MATCH,
          other: { ...MATCH.other, invisible: true, mainPhotoMediaId: 'm-none' },
        }),
    });
    const card = (await views(reader, [ADA], true).view(ME, 'mt-1')).other;
    expect(card.active_now).toBe(false);
    expect(card.photo_url).toBeNull();
    const { reader: noPhoto } = matchReader({
      match: () => Promise.resolve({ ...MATCH, other: { ...MATCH.other, mainPhotoMediaId: null } }),
    });
    expect((await views(noPhoto, []).view(ME, 'mt-1')).other).toMatchObject({
      photo_url: null,
      active_now: false,
    });
  });

  test('below the Black Badge 403 (B0); not one of the two, 404; nothing marked', async () => {
    for (const role of ['BASIC', null]) {
      const { reader, seen } = matchReader({ role: () => Promise.resolve(role) });
      expect((await problemOf(() => views(reader).view(ME, 'mt-1')))?.code).toBe('entitlement');
      expect(seen).toEqual([]);
    }
    const { reader, seen } = matchReader({ match: () => Promise.resolve(null) });
    expect((await problemOf(() => views(reader).view(ME, 'mt-1')))?.code).toBe('not_found');
    expect(seen).toEqual([]);
  });

  test('P-1106: a card whose photo was processed before the named sizes keeps its photo_url, with its media id and null sizes', async () => {
    const { reader } = matchReader();
    const read = createMatchViews({
      reader,
      signer: legacySigner,
      consent,
      presence: { present: () => Promise.resolve(new Set<string>()) },
      badge: badge().store,
      entitlements: resolver(true),
    });
    expect((await read.view(ME, 'mt-1')).other).toMatchObject({
      photo_url: `https://media.test/${M_ADA}`,
      photo_media_id: M_ADA,
      photo_variants: { avatar: null, card: null, full: null },
    });
  });
});

describe('the likes routes', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  const appWith = (deps: { settings?: LikesSettings; likes?: Likes; matches?: MatchViews }) => {
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    mountLikesRoutes(app, { guards, ...(deps.settings ? { settings: deps.settings } : {}) });
    mountLikesListRoute(app, { guards, ...(deps.likes ? { likes: deps.likes } : {}) });
    mountMatchViewRoute(app, { guards, ...(deps.matches ? { matches: deps.matches } : {}) });
    return app;
  };
  const MATCH_ID = '0190a8a4-0000-7000-8000-000000000449';

  test('summary, filter, list and match read reach their services for the signed-in member', async () => {
    const calls: unknown[] = [];
    const app = appWith({
      settings: {
        summary: (id) => {
          calls.push(['summary', id]);
          return Promise.resolve({ new_likes: 0, counts: { like: 0, somewhat: 0, direct: 0 } });
        },
        saveFilter: (id, filter) => {
          calls.push(['save', id, filter]);
          return Promise.resolve(filter);
        },
      },
      likes: {
        list: (id, query) => {
          calls.push(['list', id, query]);
          return Promise.resolve({ items: [], count: 0, next_cursor: null, has_more: false });
        },
      },
      matches: {
        view: (id, matchId) => {
          calls.push(['match', id, matchId]);
          return Promise.reject(Object.assign(new Error('x'), {}));
        },
        fresh: (id, cursor) => {
          calls.push(['fresh', id, cursor]);
          return Promise.resolve({ items: [], next_cursor: null, has_more: false });
        },
      },
    });
    expect((await app.request('/v1/likes/summary')).status).toBe(200);
    const put = await app.request('/v1/me/likes-filter', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sort: 'near', kinds: ['like'] }),
    });
    expect(await put.json()).toEqual({ sort: 'near', kinds: ['like'] });
    expect((await app.request('/v1/likes?direction=received&kinds=like')).status).toBe(200);
    await app.request(`/v1/matches/${MATCH_ID}`);
    expect(await (await app.request('/v1/matches?cursor=abc')).json()).toEqual({
      items: [],
      next_cursor: null,
      has_more: false,
    });
    expect(calls).toEqual([
      ['summary', ME],
      ['save', ME, { sort: 'near', kinds: ['like'] }],
      ['list', ME, { direction: 'received', kinds: 'like' }],
      ['match', ME, MATCH_ID],
      ['fresh', ME, 'abc'],
    ]);
  });

  test('a filter with no kinds, or a list without a direction, never reaches a service', async () => {
    const app = appWith({});
    const put = await app.request('/v1/me/likes-filter', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sort: 'new', kinds: [] }),
    });
    expect(put.status).toBe(422);
    expect((await app.request('/v1/likes')).status).toBe(422);
  });

  test('without their services the routes answer 503', async () => {
    const app = appWith({});
    expect((await app.request('/v1/likes/summary')).status).toBe(503);
    expect((await app.request('/v1/likes?direction=sent')).status).toBe(503);
    expect((await app.request(`/v1/matches/${MATCH_ID}`)).status).toBe(503);
    expect((await app.request('/v1/matches')).status).toBe(503);
    const put = await app.request('/v1/me/likes-filter', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sort: 'new', kinds: ['like'] }),
    });
    expect(put.status).toBe(503);
  });
});
