import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../platform/errors';
import { createDeck, DECK_SERVED_RETRY_AFTER_SECONDS, type DeckDeps } from './application/deck';
import type { ServedSet } from './application/served-set';
import type { CardRow, DeckCache, DeckTab } from './application/deck-ports';
import { visibleSpecKeys, type SpecConsent } from './application/shared-ports';
import {
  distanceBand,
  emptyReason,
  isStale,
  needsRefill,
  pageAllowance,
  parseDistanceBands,
  positiveIntOr,
  servePage,
  showScarcity,
  parseDistanceSteps,
  suggestedDistance,
  type CachedDeck,
  type DeckCandidate,
} from './domain/deck';
import {
  DECK_REDIS_TIMEOUT_MS,
  deckCacheKey,
  deckRebuiltKey,
  decodeDeck,
  encodeDeck,
  KEEP_SCRIPT,
  presenceKey,
  redisDeckCache,
  redisDeckInvalidation,
  redisPresence,
} from './infrastructure/redis-deck';
import {
  redisRefillQueue,
  resolverDeckEntitlements,
  specQuotaPort,
} from './infrastructure/deck-adapters';
import { redisServedSet } from './infrastructure/redis-served-set';
import type { EntitlementResolver } from '@1minitman/entitlements';
import type { Database } from '@1minitman/db';

/** P-1106: a media id is a UUID in the contract; the card's id ends in its member's last two digits. */
const PHOTO_PREFIX = '0190a8a4-0000-7000-9000-0000000000';

// MOD-07-API-02 (P-0428): the deck without a database (rules 12–17), the coordinator's sensitive
// spec guard, and the Redis adapters. The reader's SQL is deck.integration.test.ts.

const VIEWER = '0190a000-0000-7000-8000-000000000428';
const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const candidate = (n: number, over: Partial<DeckCandidate> = {}): DeckCandidate => ({
  userId: id(n),
  spotlight: false,
  sharedSpecs: [],
  lastActive: 'today',
  distanceBand: '2',
  ...over,
});

const problemOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a problem');
};

describe('domain', () => {
  test('a page skips what was served today; refill under three pages (P-1183)', () => {
    const cached = [1, 2, 3, 4].map((n) => candidate(n));
    const { page, rest } = servePage(cached, new Set([id(2)]), 2);
    expect(page.map((c) => c.userId)).toEqual([id(1), id(3)]);
    expect(rest.map((c) => c.userId)).toEqual([id(4)]);
    expect(needsRefill(29)).toBe(true);
    expect(needsRefill(30)).toBe(false);
    expect(isStale(NOW - 15 * 60 * 1000 + 1, NOW)).toBe(false);
    expect(isStale(NOW - 15 * 60 * 1000, NOW)).toBe(true);
  });

  test('rule 15: a band, never a distance; the bands come from config, else the seed', () => {
    const bands = parseDistanceBands([10, 2, 5, 5, -1, 2.5, 'x']);
    expect(bands).toEqual([2, 5, 10]);
    expect(parseDistanceBands(null)).toEqual([2, 5, 10, 25, 50, 100]);
    expect(parseDistanceBands([])).toEqual([2, 5, 10, 25, 50, 100]);
    expect(distanceBand(0.4, bands)).toBe('2');
    expect(distanceBand(5, bands)).toBe('5');
    expect(distanceBand(5.1, bands)).toBe('10');
    expect(distanceBand(42, bands)).toBe('10+');
    expect(distanceBand(null, bands)).toBeNull();
    expect(distanceBand(-1, bands)).toBeNull();
  });

  test('P-0777: distance steps parse as an ascending list within 1–500, else null', () => {
    expect(parseDistanceSteps([10, 25, 50, 100, 200, 500])).toEqual([10, 25, 50, 100, 200, 500]);
    for (const bad of [
      undefined,
      null,
      '10,25',
      [],
      [25, 10],
      [10, 10],
      [0, 5],
      [10, 501],
      [2.5],
    ]) {
      expect(parseDistanceSteps(bad)).toBeNull();
    }
  });

  test('P-0777: the suggestion is the smallest step above the saved distance; none at or past the last', () => {
    const steps = [10, 25, 50, 100, 200, 500];
    expect(suggestedDistance(5, steps)).toBe(10);
    expect(suggestedDistance(10, steps)).toBe(25);
    expect(suggestedDistance(30, steps)).toBe(50);
    expect(suggestedDistance(500, steps)).toBeNull();
    expect(suggestedDistance(30, null)).toBeNull();
  });

  test('scarcity below the threshold; ES1 reasons; config integers', () => {
    expect(showScarcity(4, 5)).toBe(true);
    expect(showScarcity(5, 5)).toBe(false);
    expect(emptyReason(0)).toBe('no_candidates');
    expect(emptyReason(7)).toBe('seen_all_today');
    expect(positiveIntOr(3, 9)).toBe(3);
    expect(positiveIntOr('3', 9)).toBe(9);
  });
});

describe('sensitive specs (the coordinator’s guard)', () => {
  const consent = (held: Record<string, string[]>): SpecConsent => ({
    sensitiveSets: () =>
      Promise.resolve(
        new Map([
          ['faith', 'faith'],
          ['genotype', 'genotype'],
        ]),
      ),
    hasConsent: (member, kind) => Promise.resolve((held[member] ?? []).includes(kind)),
  });

  test('a sensitive key is dropped unless both members consent now; others pass', async () => {
    const keys = ['faith:christian', 'genotype:aa', 'diet:vegan'];
    expect(await visibleSpecKeys(consent({ [VIEWER]: ['faith'] }), VIEWER, id(1), keys)).toEqual([
      'diet:vegan',
    ]);
    expect(
      await visibleSpecKeys(
        consent({ [VIEWER]: ['faith'], [id(1)]: ['faith', 'genotype'] }),
        VIEWER,
        id(1),
        keys,
      ),
    ).toEqual(['faith:christian', 'diet:vegan']);
  });
});

interface Options {
  /** P-0622: the refill queue; 'fail' rejects every request. */
  refill?: 'ok' | 'fail';
  restricted?: boolean;
  /** P-1441: the viewer paused their profile. */
  paused?: boolean;
  international?: boolean;
  otherMarket?: boolean;
  candidates?: DeckCandidate[];
  served?: string[];
  cached?: DeckCandidate[] | null;
  joined?: number;
  city?: number | null;
  present?: string[];
  invisible?: string[];
  consentHeld?: Record<string, string[]>;
  gone?: string[];
  quota?: { used: number; limit: number | null; remaining: number | null };
  outstanding?: number;
  /** P-0777: the `discovery.distance_steps_km` value read; absent when unset. */
  steps?: unknown;
  /** P-1106: photos processed before the named sizes (the main rendition signs, no size does). */
  legacy?: boolean;
  /** P-1155: the cache keeps `feed:refilled:{user}:{tab}` (a rebuild in the last minute). */
  marker?: boolean;
  /** P-1150: the served set used in place of the in-memory one (a Redis-timeout fake). */
  servedSet?: ServedSet;
  /** P-1183: the cached list's age in seconds (default 0) and the day it was built for. */
  cachedAge?: number;
  cachedDay?: string;
  /** P-1293: the deck cache and the quota port used in place of the in-memory ones. */
  deckCache?: DeckCache;
  quotaPort?: DeckDeps['quota'];
}

/** P-1183: the harness's clock (epoch ms) and the local day its reader answers. */
const NOW = Date.parse('2026-12-12T10:00:00.000Z');
const DAY = '2026-12-12';

const harness = (options: Options = {}) => {
  const calls: string[] = [];
  /** P-1160: every id list the reader's `cards()` (deck_recheck) was given, in call order. */
  const cardIds: string[][] = [];
  /** How often the viewer's city (with its name) is read: once a page, never per card. */
  const cityReads = { count: 0 };
  /** The cached lists by tab; `meta` keeps each one's stamp, day and build time (P-1183). */
  const store = new Map<string, DeckCandidate[]>();
  const meta = new Map<string, Omit<CachedDeck, 'candidates'>>();
  if (options.cached) {
    store.set('for_you', options.cached);
    meta.set('for_you', {
      stamp: 'cached',
      day: options.cachedDay ?? DAY,
      builtAt: NOW - (options.cachedAge ?? 0) * 1000,
    });
  }
  const served = new Set(options.served ?? []);
  const rebuilt = new Set<string>();
  let stamps = 0;
  const readStore = (tab: string): CachedDeck | null => {
    const list = store.get(tab);
    const about = meta.get(tab);
    return list && about ? { ...about, candidates: list } : null;
  };
  /** P-1183: a test may run something between the deck's read of the list and its write. */
  let getHook: (() => Promise<CachedDeck | null>) | null = null;
  const cache: DeckCache = {
    get: (_m, tab) => (getHook ? getHook() : Promise.resolve(readStore(tab))),
    set: (_m, tab, { candidates, ...about }) => (
      calls.push(`cache set ${tab} ${about.stamp}`),
      store.set(tab, [...candidates]),
      meta.set(tab, about),
      Promise.resolve()
    ),
    keep: (_m, tab, { candidates, stamp }) => {
      const current = meta.get(tab)?.stamp === stamp;
      calls.push(`cache keep ${tab} ${stamp} ${current ? 'written' : 'lost'}`);
      if (current) store.set(tab, [...candidates]);
      return Promise.resolve(current);
    },
    ...(options.marker
      ? {
          rebuiltRecently: (_m: string, tab: DeckTab) => Promise.resolve(rebuilt.has(tab)),
          markRebuilt: (_m: string, tab: DeckTab) => (rebuilt.add(tab), Promise.resolve()),
        }
      : {}),
  };
  const deps: DeckDeps = {
    candidates: {
      candidates: (_v, tab, limit) => (
        calls.push(`query ${tab} ${limit}`),
        Promise.resolve(options.candidates ?? [])
      ),
    },
    consent: {
      sensitiveSets: () => Promise.resolve(new Map([['faith', 'faith']])),
      hasConsent: (m, k) => Promise.resolve((options.consentHeld?.[m] ?? []).includes(k)),
    },
    cache: options.deckCache ?? cache,
    served: options.servedSet ?? {
      has: (_m, target) => Promise.resolve(served.has(target)),
      which: (_m, targets) => Promise.resolve(new Set(targets.filter((t) => served.has(t)))),
      add: (_m, targets, day) => (
        calls.push(`served ${targets.length} ${day}`),
        targets.forEach((t) => served.add(t)),
        Promise.resolve()
      ),
    },
    reader: {
      localDay: () => Promise.resolve(DAY),
      paused: () => Promise.resolve(options.paused === true),
      cityOf: () => {
        cityReads.count += 1;
        const id = options.city === undefined ? 7 : options.city;
        return Promise.resolve(id === null ? null : { id, name: 'Lagos' });
      },
      filters: () => Promise.resolve({ max_distance_km: 30, age_min: 25, age_max: 40 }),
      cards: (_v, ids) => (
        cardIds.push([...ids]),
        Promise.resolve(
          ids
            .filter((i) => !(options.gone ?? []).includes(i))
            .map((i): CardRow => ({
              userId: i,
              nickname: `N${i.slice(-2)}`,
              age: 30,
              isVerified: true,
              mainPhotoMediaId: `${PHOTO_PREFIX}${i.slice(-2)}`,
              invisible: (options.invisible ?? []).includes(i),
            })),
        )
      ),
      joinedThisWeek: () => Promise.resolve(options.joined ?? 20),
      otherMarketOpen: () => Promise.resolve(options.otherMarket ?? false),
      waitlistCount: () => Promise.resolve(12),
      config: (key) =>
        Promise.resolve(
          key === 'discovery.scarcity_threshold'
            ? 5
            : key === 'discovery.distance_steps_km'
              ? options.steps
              : undefined,
        ),
    },
    signer: {
      sign: ({ mediaId, variant }) =>
        Promise.resolve(
          variant && options.legacy
            ? null
            : { url: `https://cdn.test/${mediaId}${variant ? `/${variant}` : ''}`, expiresAt: 'x' },
        ),
    },
    presence: {
      present: (ids) =>
        Promise.resolve(new Set(ids.filter((i) => (options.present ?? []).includes(i)))),
    },
    restriction: {
      restrictedFrom: (_m, scope) =>
        Promise.resolve(options.restricted === true && scope === 'discovery'),
    },
    entitlements: { international: () => Promise.resolve(options.international ?? false) },
    quota: options.quotaPort ?? {
      remaining: () => Promise.resolve(options.quota ?? { used: 3, limit: 25, remaining: 22 }),
      outstanding: () => Promise.resolve(options.outstanding ?? 0),
      capProblem: (_m, used, limit) => Promise.resolve({ upsell: 'B0', limit, used }),
    },
    ...(options.refill
      ? {
          refill: {
            request: (_m: string, refillTab: string, day: string) => {
              calls.push(day === DAY ? `refill ${refillTab}` : `refill ${refillTab} ${day}`);
              return options.refill === 'fail'
                ? Promise.reject(new Error('down'))
                : Promise.resolve();
            },
          },
          onRefillError: (error: unknown) => calls.push(`refill error ${(error as Error).message}`),
        }
      : {}),
    onServedSetError: (error, step) =>
      calls.push(`served ${step} error ${(error as Error).message}`),
    onDeckCacheError: (error, step) =>
      calls.push(`deck cache ${step} error ${(error as Error).message}`),
    now: () => NOW,
    stamp: () => `b${(stamps += 1)}`,
  };
  return {
    deck: createDeck(deps),
    calls,
    store,
    meta,
    served,
    cityReads,
    rebuilt,
    cardIds,
    cacheGet: () => Promise.resolve(readStore('for_you')),
    setGetHook: (hook: typeof getHook) => {
      getHook = hook;
    },
  };
};

describe('deck', () => {
  const tab: DeckTab = 'for_you';

  test('rule 11: at the cap, 402 quota_exhausted with the reaction route’s body', async () => {
    const { deck, calls } = harness({
      candidates: [candidate(1)],
      quota: { used: 25, limit: 25, remaining: 0 },
    });
    const error = await deck.deck(VIEWER, tab).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemError);
    expect(error).toMatchObject({
      code: 'quota_exhausted',
      details: { upsell: 'B0', limit: 25, used: 25 },
    });
    expect(calls).toEqual([]);
  });

  test('a page never puts more unreacted cards in hand than the quota left', async () => {
    const candidates = Array.from({ length: 30 }, (_, i) => candidate(i + 1));
    const four = harness({
      candidates,
      quota: { used: 20, limit: 25, remaining: 5 },
      outstanding: 1,
    });
    const page = (await four.deck.deck(VIEWER, tab)) as { cards: unknown[]; quota: unknown };
    expect(page.cards).toHaveLength(4);
    expect(page.quota).toEqual({ used: 20, limit: 25 });
    const held = harness({
      candidates,
      quota: { used: 20, limit: 25, remaining: 5 },
      outstanding: 5,
    });
    const none = (await held.deck.deck(VIEWER, tab)) as Record<string, unknown>;
    expect(none.cards).toEqual([]);
    expect(none.empty).toBeUndefined();
    expect(held.calls.some((call) => call.startsWith('served'))).toBe(false);
    const open = harness({
      candidates,
      quota: { used: 40, limit: null, remaining: null },
      outstanding: 99,
    });
    expect(((await open.deck.deck(VIEWER, tab)) as { cards: unknown[] }).cards).toHaveLength(10);
  });

  test('pageAllowance: min(10, remaining − outstanding), never below 0; no cap is a full page', () => {
    expect(pageAllowance(5, 1)).toBe(4);
    expect(pageAllowance(25, 0)).toBe(10);
    expect(pageAllowance(5, 9)).toBe(0);
    expect(pageAllowance(null, 50)).toBe(10);
  });

  test('serves 10 ranked cards, adds them to the served set, caches the rest', async () => {
    const candidates = Array.from({ length: 30 }, (_, i) => candidate(i + 1));
    const { deck, calls, store, served } = harness({
      candidates,
      present: [id(1), id(2)],
      invisible: [id(2)],
    });
    const page = (await deck.deck(VIEWER, tab)) as {
      cards: Record<string, unknown>[];
      quota: unknown;
      next_cursor: null;
    };
    expect(page.cards).toHaveLength(10);
    expect(page.cards[0]).toEqual({
      user_id: id(1),
      nickname: 'N01',
      age: 30,
      is_verified: true,
      photo_url: `https://cdn.test/${PHOTO_PREFIX}01`,
      photo_media_id: `${PHOTO_PREFIX}01`,
      photo_variants: {
        avatar: `https://cdn.test/${PHOTO_PREFIX}01/avatar`,
        card: `https://cdn.test/${PHOTO_PREFIX}01/card`,
        full: `https://cdn.test/${PHOTO_PREFIX}01/full`,
      },
      distance_band: '2',
      shared_specs: [],
      active_now: true,
    });
    // Invisible is never published as present, even while connected (rule 14).
    expect(page.cards[1]!.active_now).toBe(false);
    expect(page.quota).toEqual({ used: 3, limit: 25 });
    expect(page.next_cursor).toBeNull();
    expect(calls).toEqual(['query for_you 50', 'served 10 2026-12-12', 'cache set for_you b1']);
    expect(store.get(tab)).toHaveLength(20);
    expect(served.size).toBe(10);
    // No card carries a distance or a location (rule 15).
    expect(JSON.stringify(page)).not.toMatch(/distance_km|location|lat|lng/);
  });

  test('the query’s order is kept: the deck never re-sorts (rule 13 is decided in the database)', async () => {
    const candidates = [candidate(3), candidate(1, { spotlight: true }), candidate(2)];
    const { deck } = harness({ candidates });
    const page = (await deck.deck(VIEWER, tab)) as { cards: { user_id: string }[] };
    expect((page as { cards: { user_id: string }[] }).cards.map((card) => card.user_id)).toEqual([
      id(3),
      id(1),
      id(2),
    ]);
  });

  test('nearby and new have no rule yet: 422 on the tab, before any read (GAP-MOD07-32/33)', async () => {
    for (const unsourced of ['nearby', 'new'] as const) {
      const { deck, calls } = harness({ candidates: [candidate(1)] });
      const problem = await problemOf(deck.deck(VIEWER, unsourced));
      expect(problem.code).toBe('validation');
      expect(problem.details).toEqual({
        errors: [{ path: 'tab', code: 'not_allowed', message: 'This tab is not available yet' }],
      });
      expect(calls).toEqual([]);
    }
  });

  test('without feed.refill: a cached deck with 30 or more unserved is served without the query; under 30 is rebuilt', async () => {
    const cached = Array.from({ length: 35 }, (_, i) => candidate(i + 1));
    const full = harness({ cached });
    await full.deck.deck(VIEWER, tab);
    expect(full.calls.filter((c) => c.startsWith('query'))).toEqual([]);
    const low = harness({ cached: cached.slice(0, 29), candidates: [candidate(99)] });
    await low.deck.deck(VIEWER, tab);
    expect(low.calls.filter((c) => c.startsWith('query'))).toHaveLength(1);
  });

  test('with feed.refill (P-0622, P-1183): queued when a page leaves under three pages; a short list serves what it holds; inline only when there is no list', async () => {
    const lookups = (calls: string[]) =>
      calls.filter((c) => c.startsWith('query') || c.startsWith('refill'));
    const cached = Array.from({ length: 40 }, (_, i) => candidate(i + 1));
    // 35 unserved: this page leaves 25, under three pages: queued, no query, served from the list.
    const low = harness({ cached: cached.slice(0, 35), candidates: [candidate(99)], refill: 'ok' });
    const page = (await low.deck.deck(VIEWER, tab)) as { cards: unknown[] };
    expect(page.cards).toHaveLength(10);
    expect(lookups(low.calls)).toEqual(['refill for_you']);
    // 40 unserved: the page leaves 30: neither.
    const full = harness({ cached, refill: 'ok' });
    await full.deck.deck(VIEWER, tab);
    expect(lookups(full.calls)).toEqual([]);
    // 9 unserved: a short page of 9 is served from the list and a refill queued; no inline query.
    const short = harness({
      cached: cached.slice(0, 9),
      candidates: [candidate(99)],
      refill: 'ok',
    });
    const nine = (await short.deck.deck(VIEWER, tab)) as Record<string, unknown>;
    expect((nine.cards as unknown[]).length).toBe(9);
    expect(nine.empty).toBeUndefined();
    expect(lookups(short.calls)).toEqual(['refill for_you']);
    // No list at all: rebuilt in the request, nothing queued.
    const none = harness({ candidates: [candidate(99)], refill: 'ok' });
    await none.deck.deck(VIEWER, tab);
    expect(lookups(none.calls)).toEqual(['query for_you 50']);
    // A queue that fails never fails the deck.
    const down = harness({ cached: cached.slice(0, 14), refill: 'fail' });
    expect(((await down.deck.deck(VIEWER, tab)) as { cards: unknown[] }).cards).toHaveLength(10);
    expect(down.calls.filter((c) => c.startsWith('refill'))).toEqual([
      'refill for_you',
      'refill error down',
    ]);
  });

  test('P-1183: stale-while-revalidate: a list past 15 minutes is served and refilled; another day’s list is rebuilt inline', async () => {
    const lookups = (calls: string[]) =>
      calls.filter((c) => c.startsWith('query') || c.startsWith('refill'));
    const cached = Array.from({ length: 40 }, (_, i) => candidate(i + 1));
    const fresh = harness({ cached, cachedAge: 15 * 60 - 1, refill: 'ok' });
    expect(((await fresh.deck.deck(VIEWER, tab)) as { cards: unknown[] }).cards).toHaveLength(10);
    expect(lookups(fresh.calls)).toEqual([]);
    const stale = harness({
      cached,
      cachedAge: 15 * 60,
      candidates: [candidate(99)],
      refill: 'ok',
    });
    const page = (await stale.deck.deck(VIEWER, tab)) as { cards: { user_id: string }[] };
    expect(page.cards.map((c) => c.user_id)).toEqual(cached.slice(0, 10).map((c) => c.userId));
    expect(lookups(stale.calls)).toEqual(['refill for_you']);
    // Hours old but today's: still served, never rebuilt inline.
    const old = harness({ cached, cachedAge: 6 * 3600, candidates: [candidate(99)], refill: 'ok' });
    await old.deck.deck(VIEWER, tab);
    expect(lookups(old.calls)).toEqual(['refill for_you']);
    // Built for yesterday: today's first visit builds it in the request, under a new stamp.
    const yesterday = harness({
      cached,
      cachedDay: '2026-12-11',
      candidates: [candidate(99)],
      refill: 'ok',
    });
    const fromNew = (await yesterday.deck.deck(VIEWER, tab)) as { cards: { user_id: string }[] };
    expect(fromNew.cards.map((c) => c.user_id)).toEqual([id(99)]);
    expect(lookups(yesterday.calls)).toEqual(['query for_you 50']);
    expect(yesterday.meta.get(tab)).toEqual({ stamp: 'b1', day: DAY, builtAt: NOW });
  });

  test('P-1183: the remainder is written over the list it was read from only; a refill written meanwhile is kept, and no card repeats in the day or escapes the live recheck', async () => {
    const first = Array.from({ length: 30 }, (_, i) => candidate(i + 1));
    // The refill's list: some of the first list (already served or not), some new, ranked anew.
    const refilled = [
      ...[3, 1, 12, 25].map((n) => candidate(n)),
      ...Array.from({ length: 16 }, (_, i) => candidate(i + 101)),
    ];
    const h = harness({ cached: first, refill: 'ok', gone: [id(105), id(14)] });
    const shown: string[] = [];
    const pageOf = async () =>
      ((await h.deck.deck(VIEWER, tab)) as { cards: { user_id: string }[] }).cards.map(
        (c) => c.user_id,
      );
    shown.push(...(await pageOf()));
    expect(h.calls.filter((c) => c.startsWith('cache'))).toEqual([
      'cache keep for_you cached written',
    ]);
    // A refill lands between the next page's read and its write.
    const realGet = h.cacheGet;
    h.setGetHook(async () => {
      h.setGetHook(null);
      const read = await realGet();
      h.store.set(tab, refilled);
      h.meta.set(tab, { stamp: 'refill-1', day: DAY, builtAt: NOW });
      return read;
    });
    shown.push(...(await pageOf()));
    expect(h.calls.filter((c) => c.startsWith('cache')).at(-1)).toBe(
      'cache keep for_you cached lost',
    );
    // The refill's list stands as written.
    expect(h.meta.get(tab)?.stamp).toBe('refill-1');
    expect(h.store.get(tab)).toHaveLength(20);
    for (let i = 0; i < 4; i += 1) shown.push(...(await pageOf()));
    // No member twice in the day, none the live recheck dropped, and every new one reached.
    expect(new Set(shown).size).toBe(shown.length);
    expect(shown).not.toContain(id(105));
    expect(shown).not.toContain(id(14));
    expect(
      shown.filter((u) => refilled.some((c) => c.userId === u && Number(u.slice(-3)) > 100)),
    ).toHaveLength(15);
  });

  test('P-1155: once every listed member was served today, the list is not rebuilt again within the minute; the page says seen_all_today', async () => {
    const queries = (calls: string[]) => calls.filter((c) => c.startsWith('query')).length;
    const { deck, calls, store, rebuilt } = harness({
      candidates: [candidate(1), candidate(2), candidate(3)],
      marker: true,
      refill: 'ok',
    });
    const first = (await deck.deck(VIEWER, tab)) as { cards: unknown[] };
    expect(first.cards).toHaveLength(3);
    expect(queries(calls)).toBe(1);
    expect(rebuilt.has(tab)).toBe(true);
    // The list is kept as it is once all served, so the empty page keeps its reason.
    expect(store.get(tab)).toHaveLength(3);
    for (let i = 0; i < 3; i += 1) {
      const again = (await deck.deck(VIEWER, tab)) as {
        cards: unknown[];
        empty: { reason: string };
      };
      expect(again.cards).toEqual([]);
      expect(again.empty.reason).toBe('seen_all_today');
    }
    expect(queries(calls)).toBe(1);
    // After the minute (the marker gone) the list is rebuilt once more, and marked again.
    rebuilt.clear();
    await deck.deck(VIEWER, tab);
    expect(queries(calls)).toBe(2);
    expect(rebuilt.has(tab)).toBe(true);
  });

  test('P-1155: a short list rebuilt in the last minute serves what is left; no list at all is always built', async () => {
    const queries = (calls: string[]) => calls.filter((c) => c.startsWith('query')).length;
    const short = harness({
      cached: [candidate(1), candidate(2)],
      candidates: [candidate(9)],
      marker: true,
      refill: 'ok',
    });
    short.rebuilt.add(tab);
    const page = (await short.deck.deck(VIEWER, tab)) as { cards: { user_id: string }[] };
    expect(page.cards.map((card) => card.user_id)).toEqual([id(1), id(2)]);
    expect(queries(short.calls)).toBe(0);
    const none = harness({ candidates: [candidate(9)], marker: true });
    none.rebuilt.add(tab);
    await none.deck.deck(VIEWER, tab);
    expect(queries(none.calls)).toBe(1);
  });

  test('P-1160: cards() (deck_recheck) is only given ids from the viewer’s own cached list or the rebuilt one: cache hit, rebuild, short list, exhausted list', async () => {
    // deck() takes the member and the tab only, so no request input can reach the id list; this
    // proves the ids it passes on come from the server-held lists on every path.
    const listed = (...lists: (readonly DeckCandidate[] | undefined | null)[]) =>
      new Set(lists.flatMap((list) => (list ?? []).map((c) => c.userId)));
    const outside = (cardIds: string[][], allowed: Set<string>) =>
      cardIds.flat().filter((cardId) => !allowed.has(cardId));
    const cached = Array.from({ length: 25 }, (_, i) => candidate(i + 1));
    const rebuilt = Array.from({ length: 12 }, (_, i) => candidate(i + 101));
    const paths = {
      hit: { cached, candidates: rebuilt },
      rebuild: { cached: null, candidates: rebuilt },
      short: { cached: cached.slice(0, 3), candidates: rebuilt },
      shortMarked: { cached: cached.slice(0, 3), candidates: rebuilt, marker: true },
      exhausted: {
        cached: cached.slice(0, 3),
        served: cached.slice(0, 3).map((c) => c.userId),
        candidates: [],
        marker: true,
      },
    } satisfies Record<string, Options>;
    const seen: Record<string, { calls: number; ids: number; outside: string[] }> = {};
    for (const [name, options] of Object.entries(paths)) {
      const h = harness(options);
      if (name === 'shortMarked' || name === 'exhausted') h.rebuilt.add(tab);
      for (let page = 0; page < 4; page += 1) await h.deck.deck(VIEWER, tab);
      seen[name] = {
        calls: h.cardIds.length,
        ids: h.cardIds.flat().length,
        outside: outside(h.cardIds, listed(options.cached, options.candidates)),
      };
    }
    for (const result of Object.values(seen)) expect(result.outside).toEqual([]);
    // Each path reached the reader with ids, except the exhausted list (nothing left to serve).
    expect(Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.ids > 0]))).toEqual({
      hit: true,
      rebuild: true,
      short: true,
      shortMarked: true,
      exhausted: false,
    });
    // Positive control: an id from neither list is reported.
    expect(outside([[id(1), id(999)]], listed(cached))).toEqual([id(999)]);
  });

  test('the coordinator’s guard on the card: a sensitive shared key is dropped without both consents', async () => {
    const shared = ['faith:muslim', 'diet:vegan'];
    const none = harness({ candidates: [candidate(1, { sharedSpecs: shared })] });
    const card = ((await none.deck.deck(VIEWER, tab)) as { cards: { shared_specs: string[] }[] })
      .cards[0]!;
    expect(card.shared_specs).toEqual(['diet:vegan']);
    const both = harness({
      candidates: [candidate(1, { sharedSpecs: shared })],
      consentHeld: { [VIEWER]: ['faith'], [id(1)]: ['faith'] },
    });
    const card2 = ((await both.deck.deck(VIEWER, tab)) as { cards: { shared_specs: string[] }[] })
      .cards[0]!;
    expect(card2.shared_specs).toEqual(shared);
  });

  test('ES1: no candidates, or all served today, with the viewer’s filters', async () => {
    const empty = (await harness().deck.deck(VIEWER, tab)) as { empty: unknown; cards: unknown[] };
    expect(empty.cards).toEqual([]);
    expect(empty.empty).toEqual({
      reason: 'no_candidates',
      filters: { max_distance_km: 30, age_min: 25, age_max: 40 },
    });
    const seen = (await harness({ candidates: [candidate(1)], served: [id(1)] }).deck.deck(
      VIEWER,
      tab,
    )) as { empty: { reason: string } };
    expect(seen.empty.reason).toBe('seen_all_today');
  });

  test('a member gone since the cache was built is skipped, not shown', async () => {
    const { deck } = harness({ candidates: [candidate(1), candidate(2)], gone: [id(1)] });
    const page = (await deck.deck(VIEWER, tab)) as { cards: { user_id: string }[] };
    expect(page.cards.map((c) => c.user_id)).toEqual([id(2)]);
  });

  test('rule 16: scarcity with real counts below the threshold only, and only with a city', async () => {
    const candidates = Array.from({ length: 12 }, (_, i) => candidate(i + 1));
    const once = harness({ candidates, joined: 3 });
    const scarce = (await once.deck.deck(VIEWER, tab)) as {
      scarcity: unknown;
      cards: unknown[];
    };
    // GAP-MOD07-43: the city's name comes with its id in one read for the page, not one a card.
    expect(scarce.cards).toHaveLength(10);
    expect(once.cityReads.count).toBe(1);
    expect(scarce.scarcity).toEqual({
      specs_left: 2,
      joined_this_week: 3,
      city_id: 7,
      city_name: 'Lagos',
      suggested_distance_km: null,
    });
    expect(
      ((await harness({ candidates, joined: 9 }).deck.deck(VIEWER, tab)) as { scarcity?: unknown })
        .scarcity,
    ).toBeUndefined();
    expect(
      (
        (await harness({ candidates, joined: 0, city: null }).deck.deck(VIEWER, tab)) as {
          scarcity?: unknown;
        }
      ).scarcity,
    ).toBeUndefined();
  });

  test('P-0777: the scarcity card suggests the next step above the saved 30 km; international and bad config suggest none', async () => {
    const candidates = Array.from({ length: 12 }, (_, i) => candidate(i + 1));
    const steps = [10, 25, 50, 100, 200, 500];
    const scarcityOf = async (options: Options, on: DeckTab = tab) =>
      (
        (await harness({ candidates, joined: 3, ...options }).deck.deck(VIEWER, on)) as {
          scarcity?: { suggested_distance_km: number | null };
        }
      ).scarcity;
    expect((await scarcityOf({ steps }))?.suggested_distance_km).toBe(50);
    expect((await scarcityOf({ steps: [10, 20] }))?.suggested_distance_km).toBeNull();
    expect((await scarcityOf({ steps: 'wide' }))?.suggested_distance_km).toBeNull();
    const international = await scarcityOf(
      { steps, international: true, otherMarket: true },
      'international',
    );
    expect(international).toBeDefined();
    expect(international?.suggested_distance_km).toBeNull();
  });

  test('restricted from discovery is 403 restricted before anything else', async () => {
    const { deck, calls } = harness({ restricted: true, candidates: [candidate(1)] });
    expect((await problemOf(deck.deck(VIEWER, tab))).code).toBe('restricted');
    expect(calls).toEqual([]);
  });

  test('P-1441 (TRX-1216): a paused viewer’s deck is 409 profile_paused, before any candidate is read', async () => {
    const { deck, calls } = harness({ paused: true, candidates: [candidate(1)] });
    expect((await problemOf(deck.deck(VIEWER, tab))).code).toBe('profile_paused');
    expect(calls).toEqual([]);
  });

  test('rule 17: international needs Gold; with no other market open it is "Opening soon", never empty', async () => {
    expect((await problemOf(harness().deck.deck(VIEWER, 'international'))).code).toBe(
      'entitlement',
    );
    const soon = (await harness({ international: true }).deck.deck(
      VIEWER,
      'international',
    )) as Record<string, unknown>;
    expect(soon).toMatchObject({
      tab: 'international',
      cards: [],
      opening_soon: { waitlist_count: 12 },
    });
    expect(soon.empty).toBeUndefined();
    const open = harness({ international: true, otherMarket: true, candidates: [candidate(1)] });
    expect(
      ((await open.deck.deck(VIEWER, 'international')) as { cards: unknown[] }).cards,
    ).toHaveLength(1);
  });

  test('P-1106: a card whose photo was processed before the named sizes keeps its photo_url, with its media id and null sizes', async () => {
    const { deck } = harness({ legacy: true, candidates: [candidate(1)] });
    const page = (await deck.deck(VIEWER, 'for_you')) as { cards: Record<string, unknown>[] };
    expect(page.cards[0]).toMatchObject({
      photo_url: `https://cdn.test/${PHOTO_PREFIX}01`,
      photo_media_id: `${PHOTO_PREFIX}01`,
      photo_variants: { avatar: null, card: null, full: null },
    });
  });
});

// P-1150 (TRX-924): the real Redis served set over a Redis whose chosen commands never answer, so
// each one times out after 5 ms, as the load runs saw under 50 members (P-1147).
const stalledRedis = (stalled: readonly string[]) => {
  const sets = new Map<string, Set<string>>();
  const sent: string[] = [];
  return {
    sent,
    redis: {
      send: (command: string, args: string[]): Promise<unknown> => {
        sent.push(command);
        if (stalled.includes(command)) return new Promise(() => undefined);
        const [key = '', ...members] = args;
        if (command === 'SADD') {
          const set = sets.get(key) ?? new Set<string>();
          members.forEach((member) => set.add(member));
          sets.set(key, set);
          return Promise.resolve(members.length);
        }
        if (command === 'SISMEMBER')
          return Promise.resolve(sets.get(key)?.has(members[0] ?? '') ? 1 : 0);
        if (command === 'SMISMEMBER')
          return Promise.resolve(members.map((member) => (sets.get(key)?.has(member) ? 1 : 0)));
        return Promise.resolve(1);
      },
    },
  };
};

describe('the served set timing out (P-1150)', () => {
  // Twelve cached with feed.refill on: the page comes from the cached list, no inline query.
  const twelve = Array.from({ length: 12 }, (_, i) => candidate(i + 1));

  test('a read that times out serves the page without the day de-dup, with one read tried, never a 500', async () => {
    const stalled = stalledRedis(['SMISMEMBER']);
    const { deck, calls, store } = harness({
      cached: twelve,
      refill: 'ok',
      servedSet: redisServedSet(stalled.redis, 5),
    });
    const page = await deck.deck(VIEWER, 'for_you');
    expect((page as { cards: { user_id: string }[] }).cards.map((card) => card.user_id)).toEqual(
      twelve.slice(0, 10).map((c) => c.userId),
    );
    expect(calls).toContain('served read error served set timed out');
    // One read for the list, and the timeout stops the reads (P-1150, P-1156).
    expect(stalled.sent.filter((command) => command === 'SMISMEMBER')).toHaveLength(1);
    expect(stalled.sent).not.toContain('SISMEMBER');
    // The page is still recorded, so the member can react to it (P-0430).
    expect(stalled.sent).toContain('SADD');
    expect(store.get('for_you')?.map((c) => c.userId)).toEqual([id(11), id(12)]);
  });

  test('a write that times out is 503 dependency_unavailable with Retry-After, and the page stays in the list', async () => {
    const stalled = stalledRedis(['SADD']);
    const { deck, calls, store } = harness({
      cached: twelve,
      refill: 'ok',
      servedSet: redisServedSet(stalled.redis, 5),
    });
    const error = await problemOf(deck.deck(VIEWER, 'for_you'));
    expect(error.code).toBe('dependency_unavailable');
    expect(error.status).toBe(503);
    expect(error.details.retry_after_seconds).toBe(DECK_SERVED_RETRY_AFTER_SECONDS);
    expect(calls).toContain('served write error served set timed out');
    // Nothing moved on: the cached list still holds the cards the set could not record.
    expect(store.get('for_you')).toHaveLength(12);
  });

  test('with both timing out the answer is the 503, never a 500', async () => {
    const stalled = stalledRedis(['SMISMEMBER', 'SADD']);
    const { deck } = harness({
      cached: twelve,
      refill: 'ok',
      servedSet: redisServedSet(stalled.redis, 5),
    });
    const error = await problemOf(deck.deck(VIEWER, 'for_you'));
    expect(error.status).toBe(503);
  });

  // P-1183 (coordinator, 28 Dec 2026): a refill lands while a page is in flight, and the served set
  // fails once: never, on the page's read, or on its write (unapplied, or applied but unanswered).
  // The refill strips the day's served set with one read, as feed.refill does. Only a failed read
  // (P-1150's accepted degraded path) may show a member twice.
  const interleaved = async (fault: 'none' | 'read' | 'write' | 'write-applied') => {
    const sets = new Map<string, Set<string>>();
    const stallOnce = new Set<string>();
    const redis = {
      send: (command: string, args: string[]): Promise<unknown> => {
        const [key = '', ...members] = args;
        const set = sets.get(key) ?? new Set<string>();
        if (command === 'SADD') {
          if (stallOnce.delete('SADD')) {
            if (fault === 'write-applied') members.forEach((member) => set.add(member));
            sets.set(key, set);
            return new Promise(() => undefined);
          }
          members.forEach((member) => set.add(member));
          sets.set(key, set);
          return Promise.resolve(members.length);
        }
        if (stallOnce.delete(command)) return new Promise(() => undefined);
        if (command === 'SMISMEMBER')
          return Promise.resolve(members.map((m) => (set.has(m) ? 1 : 0)));
        return Promise.resolve(1);
      },
    };
    const servedSet = redisServedSet(redis, 5);
    const first = Array.from({ length: 30 }, (_, i) => candidate(i + 1));
    const h = harness({ cached: first, refill: 'ok', servedSet });
    const shown: string[] = [];
    const page = async () => {
      try {
        const body = (await h.deck.deck(VIEWER, 'for_you')) as { cards: { user_id: string }[] };
        shown.push(...body.cards.map((card) => card.user_id));
      } catch (error) {
        if (!(error instanceof ProblemError)) throw error;
      }
    };
    await page();
    h.setGetHook(async () => {
      h.setGetHook(null);
      const read = await h.cacheGet();
      // The refill: the top ranks again plus ten new, less what the day's set holds right now.
      const built = [
        ...first.slice(0, 25),
        ...Array.from({ length: 10 }, (_, i) => candidate(i + 101)),
      ];
      const now = await servedSet.which(
        VIEWER,
        built.map((c) => c.userId),
        DAY,
      );
      const kept = built.filter((c) => !now.has(c.userId));
      h.store.set('for_you', kept.length > 0 ? kept : built);
      h.meta.set('for_you', { stamp: 'refill-1', day: DAY, builtAt: NOW });
      if (fault === 'write' || fault === 'write-applied') stallOnce.add('SADD');
      return read;
    });
    await page();
    if (fault === 'read') stallOnce.add('SMISMEMBER');
    for (let i = 0; i < 4; i += 1) await page();
    const twice = [...new Set(shown.filter((u, i) => shown.indexOf(u) !== i))];
    return { shown, twice, calls: h.calls };
  };

  test('P-1183: a refill landing mid-page repeats nobody with the served set answering, or when the page’s write times out', async () => {
    const clean = await interleaved('none');
    expect(clean.twice).toEqual([]);
    // Every new member the refill brought is reached.
    for (let n = 101; n <= 110; n += 1) expect(clean.shown).toContain(id(n));
    // Unrecorded write: the page is a 503, its cards were never shown, and are shown once later.
    const write = await interleaved('write');
    expect(write.calls).toContain('served write error served set timed out');
    expect(write.twice).toEqual([]);
    for (let n = 11; n <= 20; n += 1)
      expect(write.shown.filter((u) => u === id(n))).toHaveLength(1);
    // Recorded but unanswered: still a 503; those cards count as served and are not shown at all.
    const applied = await interleaved('write-applied');
    expect(applied.twice).toEqual([]);
    for (let n = 11; n <= 20; n += 1) expect(applied.shown).not.toContain(id(n));
  });

  test('P-1183: only a served-set read that fails (P-1150, degraded) shows a member twice: the page in flight when the refill read the set', async () => {
    const read = await interleaved('read');
    expect(read.calls).toContain('served read error served set timed out');
    // The refill read the set before page 2 recorded 11–20; the next page could not read it.
    expect(read.twice).toEqual(Array.from({ length: 10 }, (_, i) => id(i + 11)));
  });

  test('positive control: an answering Redis de-dups the day and records the page', async () => {
    const stalled = stalledRedis([]);
    const servedSet = redisServedSet(stalled.redis, 5);
    await servedSet.add(VIEWER, [id(1), id(2)], '2026-12-12');
    const { deck, calls } = harness({ cached: twelve, refill: 'ok', servedSet });
    const page = await deck.deck(VIEWER, 'for_you');
    expect((page as { cards: { user_id: string }[] }).cards.map((card) => card.user_id)).toEqual(
      twelve.slice(2, 12).map((c) => c.userId),
    );
    expect(calls.some((call) => call.includes('error'))).toBe(false);
  });

  test('P-1156: a full cached list is read with one SMISMEMBER, never one SISMEMBER per card', async () => {
    const stalled = stalledRedis([]);
    const servedSet = redisServedSet(stalled.redis, 5);
    const fifty = Array.from({ length: 50 }, (_, i) => candidate(i + 1));
    await servedSet.add(VIEWER, [id(1), id(2), id(3)], '2026-12-12');
    stalled.sent.length = 0;
    const { deck } = harness({ cached: fifty, refill: 'ok', servedSet });
    const page = await deck.deck(VIEWER, 'for_you');
    expect((page as { cards: { user_id: string }[] }).cards.map((card) => card.user_id)).toEqual(
      fifty.slice(3, 13).map((c) => c.userId),
    );
    expect(stalled.sent.filter((command) => command === 'SMISMEMBER')).toHaveLength(1);
    expect(stalled.sent).not.toContain('SISMEMBER');
  });

  test('P-1156: a Redis without SMISMEMBER still de-dups the day, one SISMEMBER per card, and is never a read failure', async () => {
    const stalled = stalledRedis([]);
    const redis = {
      send: (command: string, args: string[]) =>
        command === 'SMISMEMBER'
          ? Promise.reject(new Error("ERR unknown command 'SMISMEMBER'"))
          : stalled.redis.send(command, args),
    };
    const reported: string[] = [];
    const servedSet = redisServedSet(redis, 5, '', (command) => reported.push(command));
    await servedSet.add(VIEWER, [id(1), id(2)], '2026-12-12');
    const { deck, calls } = harness({ cached: twelve, refill: 'ok', servedSet });
    const page = await deck.deck(VIEWER, 'for_you');
    expect((page as { cards: { user_id: string }[] }).cards.map((card) => card.user_id)).toEqual(
      twelve.slice(2, 12).map((c) => c.userId),
    );
    expect(reported).toEqual(['SMISMEMBER']);
    expect(stalled.sent.filter((command) => command === 'SISMEMBER')).toHaveLength(12);
    expect(calls.some((call) => call.includes('error'))).toBe(false);
  });
});

// P-1293 (TRX-1067): the rest of the deck's Redis under the same stall, through the real adapters:
// the outstanding count (SMEMBERS on the served set) and the deck cache (GET, SET, EVAL). Each is
// P-1150's rule: never a 500. The load run's one 500 was the SMEMBERS (P-1269 §10).
const stalledDeckRedis = (stalled: readonly string[], seeded?: CachedDeck) => {
  const map = new Map<string, string>();
  if (seeded) map.set(deckCacheKey(VIEWER, 'for_you'), encodeDeck(seeded));
  const sent: string[] = [];
  const stall = <T>(command: string, answer: () => T): Promise<T> => {
    sent.push(command);
    return stalled.includes(command) ? new Promise(() => undefined) : Promise.resolve(answer());
  };
  return {
    sent,
    map,
    redis: {
      get: (key: string) => stall('GET', () => map.get(key) ?? null),
      set: (key: string, value: string) => stall('SET', () => (map.set(key, value), 'OK')),
      exists: () => Promise.resolve(false),
      send: (command: string, args: string[]) =>
        stall(command, () => {
          if (command === 'EVAL') {
            const [, , key = '', prefix = '', value = ''] = args;
            if (!(map.get(key) ?? '').startsWith(prefix)) return 0;
            map.set(key, value);
            return 1;
          }
          return 1;
        }),
    },
  };
};

describe('the rest of the deck timing out (P-1293)', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => candidate(i + 1));
  const capped = { used: 3, limit: 25, remaining: 22 };
  const quotaOver = (redis: { send(command: string, args: string[]): Promise<unknown> }) =>
    specQuotaPort({
      database: {} as Database,
      quota: {
        remaining: () => Promise.resolve(capped),
        capPayload: () => ({ upsell: '', used: 0, limit: 0 }),
      } as never,
      ledger: { role: () => Promise.reject(new Error('unused')) },
      redis: redis as never,
      timeoutMs: 5,
    });

  test('a capped member whose outstanding count times out gets the page: none outstanding, the reads stopped, never a 500', async () => {
    const stalled = stalledRedis(['SMEMBERS']);
    const { deck, calls } = harness({
      cached: twelve,
      refill: 'ok',
      servedSet: redisServedSet(stalled.redis, 5),
      quotaPort: quotaOver(stalled.redis),
    });
    const page = (await deck.deck(VIEWER, 'for_you')) as { cards: { user_id: string }[] };
    expect(page.cards.map((card) => card.user_id)).toEqual(
      twelve.slice(0, 10).map((c) => c.userId),
    );
    expect(calls).toContain('served read error served set timed out');
    // P-1150: after the failed read no other served-set read waits out its own timeout.
    expect(stalled.sent).not.toContain('SMISMEMBER');
    // The page is still recorded, so the member can react to it.
    expect(stalled.sent).toContain('SADD');
  });

  test('positive control: with the served set answering, the count and the reads run and nothing is reported', async () => {
    const stalled = stalledRedis([]);
    const { deck, calls } = harness({
      cached: twelve,
      refill: 'ok',
      servedSet: redisServedSet(stalled.redis, 5),
      quotaPort: quotaOver(stalled.redis),
    });
    expect(((await deck.deck(VIEWER, 'for_you')) as { cards: unknown[] }).cards).toHaveLength(10);
    expect(stalled.sent).toEqual(['SMEMBERS', 'SMISMEMBER', 'SADD', 'EXPIRE']);
    expect(calls.filter((call) => call.includes('error'))).toEqual([]);
  });

  test('a deck cache read that times out builds the list and serves it', async () => {
    const stalled = stalledDeckRedis(['GET']);
    const { deck, calls } = harness({
      candidates: twelve,
      deckCache: redisDeckCache(stalled.redis, 5),
    });
    const page = (await deck.deck(VIEWER, 'for_you')) as { cards: unknown[] };
    expect(page.cards).toHaveLength(10);
    expect(calls).toContain('deck cache read error deck cache timed out');
    expect(calls).toContain('query for_you 50');
    // The built list is written as usual.
    expect(stalled.sent).toContain('SET');
  });

  test('a deck cache write that times out, after the page is recorded, still serves the page', async () => {
    const stalled = stalledDeckRedis(['SET']);
    const { deck, calls, served } = harness({
      candidates: twelve,
      deckCache: redisDeckCache(stalled.redis, 5),
    });
    const page = (await deck.deck(VIEWER, 'for_you')) as { cards: unknown[] };
    expect(page.cards).toHaveLength(10);
    expect(calls).toContain('deck cache write error deck cache timed out');
    expect(served.size).toBe(10);
  });

  test('a compare-and-set (P-1183 keep, EVAL) that times out still serves the page', async () => {
    const stalled = stalledDeckRedis(['EVAL'], {
      candidates: twelve,
      // A stored list's stamp is a UUID (the format's header).
      stamp: crypto.randomUUID(),
      day: DAY,
      builtAt: NOW,
    });
    const { deck, calls, served } = harness({
      refill: 'ok',
      deckCache: redisDeckCache(stalled.redis, 5),
    });
    const page = (await deck.deck(VIEWER, 'for_you')) as { cards: { user_id: string }[] };
    expect(page.cards.map((card) => card.user_id)).toEqual(
      twelve.slice(0, 10).map((c) => c.userId),
    );
    expect(stalled.sent).toContain('EVAL');
    expect(calls).toContain('deck cache write error deck cache timed out');
    expect(served.size).toBe(10);
  });
});

describe('redis adapters', () => {
  const memory = (opts: { failExists?: boolean; failGet?: boolean } = {}) => {
    const map = new Map<string, { value: string; seconds: number }>();
    return {
      map,
      get: (key: string) =>
        opts.failGet
          ? Promise.reject(new Error('down'))
          : Promise.resolve(map.get(key)?.value ?? null),
      set: (key: string, value: string, _mode: 'EX', seconds: number) => (
        map.set(key, { value, seconds }),
        Promise.resolve('OK')
      ),
      exists: (key: string) =>
        opts.failExists ? Promise.reject(new Error('down')) : Promise.resolve(map.has(key)),
    };
  };

  /**
   * P-1183: `send` for the deck cache, with KEEP_SCRIPT run as Redis would (one step), SET KEEPTTL,
   * and, with `evalUnknown`, EVAL refused as an unknown command.
   */
  const scripted = (redis: ReturnType<typeof memory>, opts: { evalUnknown?: boolean } = {}) => {
    const sent: string[] = [];
    return {
      ...redis,
      sent,
      send: (command: string, args: string[]) => {
        sent.push(command);
        if (command === 'EVAL') {
          if (opts.evalUnknown) {
            return Promise.reject(
              new Error("ERR unknown command 'EVAL', with args beginning with: "),
            );
          }
          expect(args.slice(0, 2)).toEqual([KEEP_SCRIPT, '1']);
          const [, , key, prefix, value] = args as [string, string, string, string, string];
          const current = redis.map.get(key);
          if (!current?.value.startsWith(prefix)) return Promise.resolve(0);
          redis.map.set(key, { value, seconds: current.seconds });
          return Promise.resolve(1);
        }
        if (command === 'SET' && args[2] === 'KEEPTTL') {
          const [key, value] = args as [string, string];
          redis.map.set(key, { value, seconds: redis.map.get(key)?.seconds ?? -1 });
          return Promise.resolve('OK');
        }
        return Promise.reject(new Error(`unexpected ${command}`));
      },
    };
  };
  const STAMP = '0190a8a4-0000-7000-9000-00000000aaaa';
  const OTHER = '0190a8a4-0000-7000-9000-00000000bbbb';

  test('P-1183: the deck cache keeps a stamped list for a day under feed:{user}:{tab}; junk and older formats read as none', async () => {
    const redis = scripted(memory());
    const cache = redisDeckCache(redis);
    const list = [
      candidate(1, { sharedSpecs: ['diet:vegan'] }),
      candidate(2, { distanceBand: null, lastActive: 'older' }),
    ];
    const deck = { candidates: list, stamp: STAMP, day: '2026-12-12', builtAt: NOW };
    await cache.set(VIEWER, 'nearby', deck);
    const stored = redis.map.get(deckCacheKey(VIEWER, 'nearby'))!;
    expect(stored.seconds).toBe(24 * 60 * 60);
    expect(stored.value).toBe(`v2:${STAMP}:2026-12-12:${NOW}:${JSON.stringify(list)}`);
    expect(await cache.get(VIEWER, 'nearby')).toEqual(deck);
    expect(decodeDeck(encodeDeck(deck))).toEqual(deck);
    expect(await cache.get(VIEWER, 'new')).toBeNull();
    const junk = [
      '[{"userId":1}]',
      'nope',
      // Before P-1183: a bare array, rebuilt once, never served.
      JSON.stringify(list),
      // A header with a bad stamp, day or time, or a body that is not a list.
      `v2:not-a-stamp:2026-12-12:${NOW}:[]`,
      `v2:${STAMP}:12-12-2026:${NOW}:[]`,
      `v2:${STAMP}:2026-12-12:x:[]`,
      `v2:${STAMP}:2026-12-12:${NOW}:{}`,
      `v2:${STAMP}:2026-12-12:${NOW}:[nope`,
      `v3:${STAMP}:2026-12-12:${NOW}:[]`,
    ];
    for (const value of junk) {
      redis.map.set(deckCacheKey(VIEWER, 'new'), { value, seconds: 1 });
      expect(await cache.get(VIEWER, 'new')).toBeNull();
    }
    // A list cached before P-0621 (a timestamp and kilometres) is rebuilt, never served.
    const old = {
      userId: id(1),
      spotlight: false,
      sharedSpecs: [],
      lastActiveAt: null,
      distanceKm: 3,
    };
    const badBucket = { ...candidate(1), lastActive: '2026-12-12T08:00:00.000Z' };
    for (const row of [old, badBucket]) {
      redis.map.set(deckCacheKey(VIEWER, 'new'), {
        value: `v2:${STAMP}:2026-12-12:${NOW}:${JSON.stringify([row])}`,
        seconds: 1,
      });
      expect(await cache.get(VIEWER, 'new')).toBeNull();
    }
  });

  test('P-1183: keep writes the remainder over its own stamp only, in one script, keeping the TTL; a refill’s list is never replaced', async () => {
    const redis = scripted(memory());
    const cache = redisDeckCache(redis);
    const list = [1, 2, 3].map((n) => candidate(n));
    const deck = { candidates: list, stamp: STAMP, day: '2026-12-12', builtAt: NOW };
    await cache.set(VIEWER, 'for_you', deck);
    redis.map.get(deckCacheKey(VIEWER, 'for_you'))!.seconds = 1234;
    expect(await cache.keep(VIEWER, 'for_you', { ...deck, candidates: list.slice(2) })).toBe(true);
    expect(await cache.get(VIEWER, 'for_you')).toEqual({ ...deck, candidates: list.slice(2) });
    expect(redis.map.get(deckCacheKey(VIEWER, 'for_you'))!.seconds).toBe(1234);
    // A refill wrote a new list under another stamp: the old reader's remainder is dropped.
    const refill = { ...deck, stamp: OTHER, candidates: [candidate(9)] };
    await cache.set(VIEWER, 'for_you', refill);
    expect(await cache.keep(VIEWER, 'for_you', { ...deck, candidates: [] })).toBe(false);
    expect(await cache.get(VIEWER, 'for_you')).toEqual(refill);
    // Gone in between (expired or invalidated): nothing written back.
    expect(await cache.keep(VIEWER, 'international', deck)).toBe(false);
    expect(redis.map.has(deckCacheKey(VIEWER, 'international'))).toBe(false);
    expect(redis.sent).toEqual(['EVAL', 'EVAL', 'EVAL']);
  });

  test('P-1183: a Redis without EVAL is reported once, and keep then compares and writes in two steps', async () => {
    const redis = scripted(memory(), { evalUnknown: true });
    const reported: string[] = [];
    const cache = redisDeckCache(redis, DECK_REDIS_TIMEOUT_MS, (command) => reported.push(command));
    const list = [1, 2].map((n) => candidate(n));
    const deck = { candidates: list, stamp: STAMP, day: '2026-12-12', builtAt: NOW };
    await cache.set(VIEWER, 'for_you', deck);
    expect(await cache.keep(VIEWER, 'for_you', { ...deck, candidates: list.slice(1) })).toBe(true);
    expect((await cache.get(VIEWER, 'for_you'))?.candidates).toEqual(list.slice(1));
    await cache.set(VIEWER, 'for_you', { ...deck, stamp: OTHER });
    expect(await cache.keep(VIEWER, 'for_you', deck)).toBe(false);
    expect((await cache.get(VIEWER, 'for_you'))?.stamp).toBe(OTHER);
    expect(reported).toEqual(['EVAL']);
    expect(redis.sent).toEqual(['EVAL', 'SET']);
    // Any other EVAL failure is the caller's (the deck answers as for any cache failure).
    const failing = redisDeckCache({
      ...memory(),
      send: () => Promise.reject(new Error('READONLY')),
    });
    await expect(failing.keep(VIEWER, 'for_you', deck)).rejects.toThrow('READONLY');
  });

  test('presence reads presence:{user}: online only, never away or dnd (P-0618); a Redis failure shows nobody present; a slow cache times out', async () => {
    const redis = memory();
    redis.map.set(presenceKey(id(1)), { value: 'online', seconds: 120 });
    redis.map.set(presenceKey(id(3)), { value: 'away', seconds: 120 });
    redis.map.set(presenceKey(id(4)), { value: 'dnd', seconds: 120 });
    redis.map.set(presenceKey(id(5)), { value: 'junk', seconds: 120 });
    expect([...(await redisPresence(redis).present([id(1), id(2), id(3), id(4), id(5)]))]).toEqual([
      id(1),
    ]);
    expect([...(await redisPresence(memory({ failGet: true })).present([id(1)]))]).toEqual([]);
    const slow = redisDeckCache(
      {
        get: () => new Promise(() => undefined),
        set: () => new Promise(() => undefined),
        exists: () => Promise.resolve(false),
        send: () => new Promise(() => undefined),
      },
      5,
    );
    await expect(slow.get(VIEWER, 'for_you')).rejects.toThrow('timed out');
  });

  // P-1156: presence over `send`, as main.ts wires it (Bun's client).
  const withSend = (mget: (args: string[]) => Promise<unknown>) => {
    const redis = memory();
    const sent: string[] = [];
    const gets: string[] = [];
    const get = redis.get;
    return {
      redis: Object.assign(redis, {
        get: (key: string) => (gets.push(key), get(key)),
        send: (command: string, args: string[]) => (sent.push(command), mget(args)),
      }),
      sent,
      gets,
    };
  };

  test('P-1156: presence reads every card in one MGET, online only, nothing sent for no ids', async () => {
    const { redis, sent, gets } = withSend((keys) =>
      Promise.resolve(
        keys.map((key) =>
          key === presenceKey(id(1)) ? 'online' : key === presenceKey(id(3)) ? 'away' : null,
        ),
      ),
    );
    const presence = redisPresence(redis);
    expect([...(await presence.present([id(1), id(2), id(3)]))]).toEqual([id(1)]);
    expect([...(await presence.present([]))]).toEqual([]);
    expect(sent).toEqual(['MGET']);
    expect(gets).toEqual([]);
  });

  test('P-1156: a Redis without MGET falls back to one GET per card, reported once, and MGET is never sent again', async () => {
    const { redis, sent, gets } = withSend(() =>
      Promise.reject(new Error("ERR unknown command 'MGET'")),
    );
    redis.map.set(presenceKey(id(2)), { value: 'online', seconds: 120 });
    const reported: string[] = [];
    const presence = redisPresence(redis, DECK_REDIS_TIMEOUT_MS, (command) =>
      reported.push(command),
    );
    expect([...(await presence.present([id(1), id(2)]))]).toEqual([id(2)]);
    expect([...(await presence.present([id(2), id(3)]))]).toEqual([id(2)]);
    expect(sent).toEqual(['MGET']);
    expect(gets).toHaveLength(4);
    expect(reported).toEqual(['MGET']);
  });

  test('P-1156: an MGET that times out or fails otherwise shows nobody present, with no fallback and nothing reported; the next read tries MGET again', async () => {
    for (const mget of [
      () => new Promise<never>(() => undefined),
      () => Promise.reject(new Error('Connection closed')),
      () => Promise.resolve(['online']),
    ]) {
      const { redis, sent, gets } = withSend(mget);
      redis.map.set(presenceKey(id(1)), { value: 'online', seconds: 120 });
      const reported: string[] = [];
      const presence = redisPresence(redis, 5, (command) => reported.push(command));
      expect([...(await presence.present([id(1), id(2)]))]).toEqual([]);
      expect([...(await presence.present([id(1), id(2)]))]).toEqual([]);
      expect(sent).toEqual(['MGET', 'MGET']);
      expect(gets).toEqual([]);
      expect(reported).toEqual([]);
    }
  });
});

describe('the deck’s rebuild marker and list invalidation (P-1155)', () => {
  test('feed:refilled:{user}:{tab} is the worker’s marker, 60 seconds; unreadable reads as not rebuilt', async () => {
    const map = new Map<string, { value: string; seconds: number }>();
    const redis = {
      get: () => Promise.resolve(null),
      set: (key: string, value: string, _mode: 'EX', seconds: number) => (
        map.set(key, { value, seconds }),
        Promise.resolve('OK')
      ),
      exists: (key: string) => Promise.resolve(map.has(key)),
      send: () => Promise.reject(new Error('unused')),
    };
    const cache = redisDeckCache(redis);
    expect(await cache.rebuiltRecently!(VIEWER, 'for_you')).toBe(false);
    await cache.markRebuilt!(VIEWER, 'for_you');
    expect(map.get(`feed:refilled:${VIEWER}:for_you`)).toEqual({ value: '1', seconds: 60 });
    expect(deckRebuiltKey(VIEWER, 'for_you')).toBe(`feed:refilled:${VIEWER}:for_you`);
    expect(await cache.rebuiltRecently!(VIEWER, 'for_you')).toBe(true);
    expect(await cache.rebuiltRecently!(VIEWER, 'international')).toBe(false);
    const down = redisDeckCache({
      get: () => Promise.reject(new Error('down')),
      set: () => Promise.reject(new Error('down')),
      exists: () => Promise.reject(new Error('down')),
      send: () => Promise.reject(new Error('down')),
    });
    expect(await down.rebuiltRecently!(VIEWER, 'for_you')).toBe(false);
    expect(await down.markRebuilt!(VIEWER, 'for_you')).toBeUndefined();
  });

  test('a save drops the member’s lists and markers on every tab in one DEL; a Redis failure is reported, never thrown', async () => {
    const sent: string[][] = [];
    await redisDeckInvalidation({
      send: (command, args) => (sent.push([command, ...args]), Promise.resolve(8)),
    })(VIEWER);
    expect(sent).toEqual([
      [
        'DEL',
        ...(['for_you', 'nearby', 'new', 'international'] as const).flatMap((t) => [
          deckCacheKey(VIEWER, t),
          deckRebuiltKey(VIEWER, t),
        ]),
      ],
    ]);
    const errors: unknown[] = [];
    await expect(
      redisDeckInvalidation(
        { send: () => Promise.reject(new Error('down')) },
        { onError: (e) => errors.push(e) },
      )(VIEWER),
    ).resolves.toBeUndefined();
    await expect(
      redisDeckInvalidation(
        { send: () => new Promise(() => undefined) },
        { timeoutMs: 5, onError: (e) => errors.push(e) },
      )(VIEWER),
    ).resolves.toBeUndefined();
    expect(errors.map((e) => (e as Error).message)).toEqual(['down', 'deck cache timed out']);
  });
});

describe('the deck’s entitlement and served-set reads (P-0621)', () => {
  test('international is Gold’s discovery.international; deal-breakers are Premium+’s profile.premium_sections', async () => {
    const of = (values: Record<string, unknown> | null) =>
      resolverDeckEntitlements({
        resolve: () => Promise.resolve(values === null ? null : { entitlements: values }),
      } as unknown as EntitlementResolver);
    const gold = of({ 'discovery.international': true, 'profile.premium_sections': true });
    const premium = of({ 'profile.premium_sections': true, 'discovery.international': 'yes' });
    const none = of(null);
    expect([await gold.international(VIEWER), await gold.dealbreakers(VIEWER)]).toEqual([
      true,
      true,
    ]);
    expect([await premium.international(VIEWER), await premium.dealbreakers(VIEWER)]).toEqual([
      false,
      true,
    ]);
    expect([await none.international(VIEWER), await none.dealbreakers(VIEWER)]).toEqual([
      false,
      false,
    ]);
  });

  test('a served set that does not answer in time rejects (the deck fails closed, 503)', async () => {
    const port = specQuotaPort({
      database: {} as Database,
      quota: {
        remaining: () => Promise.reject(new Error('unused')),
        capPayload: () => ({ upsell: '', used: 0, limit: 0 }),
      },
      ledger: { role: () => Promise.reject(new Error('unused')) },
      redis: { send: () => new Promise(() => undefined) } as never,
      timeoutMs: 5,
    });
    await expect(port.outstanding(VIEWER, '2026-12-17')).rejects.toThrow('served set timed out');
  });

  test('the refill queue adds <member>:<tab>:<deal-breaker flag>:<local day> to feed:refill, as the worker reads it', async () => {
    const sent: string[][] = [];
    const queue = (premium: boolean) =>
      redisRefillQueue({
        redis: {
          send: (command: string, args: string[]) => (
            sent.push([command, ...args]),
            Promise.resolve(1)
          ),
        } as never,
        entitlements: { dealbreakers: () => Promise.resolve(premium) },
        prefix: 'test:',
      });
    await queue(false).request(VIEWER, 'for_you', '2026-12-12');
    await queue(true).request(VIEWER, 'international', '2026-12-13');
    expect(sent).toEqual([
      ['SADD', 'test:feed:refill', `${VIEWER}:for_you:0:2026-12-12`],
      ['SADD', 'test:feed:refill', `${VIEWER}:international:1:2026-12-13`],
    ]);
    const slow = redisRefillQueue({
      redis: { send: () => new Promise(() => undefined) } as never,
      entitlements: { dealbreakers: () => Promise.resolve(false) },
      timeoutMs: 5,
    });
    await expect(slow.request(VIEWER, 'for_you', '2026-12-12')).rejects.toThrow(
      'refill queue timed out',
    );
  });
});
