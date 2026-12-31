import { describe, expect, test } from 'bun:test';
import { WS_CONNECTION_TTL_SECONDS } from '@1minitman/contracts';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger, type Logger } from '../../platform/logger';
import {
  createPresenceWriter,
  HIDDEN,
  INVISIBLE_ENTITLEMENT,
  isActiveNow,
  mountStatusRoutes,
  PRESENCE_PREF_TTL_SECONDS,
  PRESENCE_TTL_SECONDS,
  PRESENCE_VALUES,
  type LivePresenceStore,
  type MemberStatusService,
  type Presence,
  type SavedPreference,
} from './index';

// Live presence (P-0437; TRX-238): the heartbeat writer against fakes, and the status route's
// after-commit step.

const MEMBER = '0190a8a4-0000-7000-8000-000000000437';

const resolver = (invisible: boolean): EntitlementResolver => ({
  resolve: () => Promise.resolve({ entitlements: { [INVISIBLE_ENTITLEMENT]: invisible } } as never),
});

/** A live store in memory: `live` holds the key, `cache` the preference copy, `calls` the log. */
const memoryLive = (start: { live?: Presence; cache?: SavedPreference } = {}) => {
  const state: { live: Presence | null; cache: SavedPreference | null; calls: unknown[] } = {
    live: start.live ?? null,
    cache: start.cache ?? null,
    calls: [],
  };
  const store: LivePresenceStore = {
    put: (_id, presence, onlyIfLive) => {
      state.calls.push(['put', presence, onlyIfLive]);
      if (!onlyIfLive || state.live !== null) state.live = presence;
      return Promise.resolve();
    },
    drop: () => {
      state.calls.push(['drop']);
      state.live = null;
      return Promise.resolve();
    },
    cachedPreference: () => Promise.resolve(state.cache),
    cachePreference: (_id, presence) => {
      state.calls.push(['cache', presence]);
      state.cache = presence;
      return Promise.resolve();
    },
    forgetPreference: () => {
      state.calls.push(['forget']);
      state.cache = null;
      return Promise.resolve();
    },
  };
  return { state, store };
};

const source = (stored: SavedPreference | null, reads: string[] = []) => ({
  presencePreference: (id: string) => {
    reads.push(id);
    return Promise.resolve(stored);
  },
});

describe('the presence writer', () => {
  test('a heartbeat writes the saved presence for 120 s; a cache miss reads the profile once and fills the copy', async () => {
    const { state, store } = memoryLive();
    const reads: string[] = [];
    const writer = createPresenceWriter({
      live: store,
      preferences: source('dnd', reads),
      entitlements: resolver(false),
    });
    await writer.heartbeat(MEMBER);
    await writer.heartbeat(MEMBER);
    expect(state.live).toBe('dnd');
    expect(state.cache).toBe('dnd');
    expect(reads).toEqual([MEMBER]);
    expect(state.calls).toEqual([
      ['cache', 'dnd'],
      ['put', 'dnd', false],
      ['put', 'dnd', false],
    ]);
  });

  test('an invisible member with the entitlement has no live key; without it they show online', async () => {
    const gold = memoryLive({ live: 'online', cache: 'invisible' });
    await createPresenceWriter({
      live: gold.store,
      preferences: source(null),
      entitlements: resolver(true),
    }).heartbeat(MEMBER);
    expect(gold.state.live).toBeNull();
    const lapsed = memoryLive({ cache: 'invisible' });
    await createPresenceWriter({
      live: lapsed.store,
      preferences: source(null),
      entitlements: resolver(false),
    }).heartbeat(MEMBER);
    expect(lapsed.state.live).toBe('online');
  });

  test('a member with no profile yet shows online, the column’s default, and nothing is cached', async () => {
    const { state, store } = memoryLive();
    await createPresenceWriter({
      live: store,
      preferences: source(null),
      entitlements: resolver(false),
    }).heartbeat(MEMBER);
    expect(state.live).toBe('online');
    expect(state.cache).toBeNull();
  });

  test('switching to invisible removes the live key at once; the cache follows', async () => {
    const { state, store } = memoryLive({ live: 'online', cache: 'online' });
    await createPresenceWriter({
      live: store,
      preferences: source('online'),
      entitlements: resolver(true),
    }).saved(MEMBER, 'invisible');
    expect(state.live).toBeNull();
    expect(state.cache).toBe('invisible');
    expect(state.calls).toEqual([['cache', 'invisible'], ['drop']]);
  });

  test('another change rewrites the key only while the member is connected', async () => {
    const connected = memoryLive({ live: 'online' });
    const writer = (live: LivePresenceStore) =>
      createPresenceWriter({ live, preferences: source('online'), entitlements: resolver(false) });
    await writer(connected.store).saved(MEMBER, 'away');
    expect(connected.state.live).toBe('away');
    const away = memoryLive();
    await writer(away.store).saved(MEMBER, 'dnd');
    expect(away.state.live).toBeNull();
    expect(away.state.calls).toEqual([
      ['cache', 'dnd'],
      ['put', 'dnd', true],
    ]);
  });

  test('P-1030: Show active status off is Invisible for everyone: no key on a heartbeat, with or without the entitlement', async () => {
    for (const invisible of [false, true]) {
      const { state, store } = memoryLive({ live: 'online' });
      await createPresenceWriter({
        live: store,
        preferences: source(HIDDEN),
        entitlements: resolver(invisible),
      }).heartbeat(MEMBER);
      expect(state.live).toBeNull();
      expect(state.cache).toBe(HIDDEN);
    }
  });

  test('P-1030: a status saved while Show active status is off writes no key and keeps the member hidden', async () => {
    for (const start of [{ cache: HIDDEN }, {}] as const) {
      const { state, store } = memoryLive({ live: 'online', ...start });
      await createPresenceWriter({
        live: store,
        preferences: source(HIDDEN),
        entitlements: resolver(false),
      }).saved(MEMBER, 'online');
      expect(state.live).toBeNull();
      expect(state.calls).toEqual([['drop']]);
    }
  });

  test('P-1030: turning Show active status off clears the copy and drops the key; on, the saved presence is written at once', async () => {
    const off = memoryLive({ live: 'online', cache: 'online' });
    await createPresenceWriter({
      live: off.store,
      preferences: source(HIDDEN),
      entitlements: resolver(false),
    }).activeStatusSaved(MEMBER, false);
    expect(off.state.live).toBeNull();
    expect(off.state.cache).toBeNull();
    expect(off.state.calls).toEqual([['forget'], ['drop']]);
    // On again, with no socket key left: the member is in the app now, so it is written.
    const on = memoryLive({ cache: HIDDEN });
    await createPresenceWriter({
      live: on.store,
      preferences: source('dnd'),
      entitlements: resolver(false),
    }).activeStatusSaved(MEMBER, true);
    expect(on.state.live).toBe('dnd');
    expect(on.state.calls).toEqual([['forget'], ['cache', 'dnd'], ['put', 'dnd', false]]);
    // On again for a Gold member whose saved choice is Invisible: still no key.
    const gold = memoryLive({ cache: HIDDEN });
    await createPresenceWriter({
      live: gold.store,
      preferences: source('invisible'),
      entitlements: resolver(true),
    }).activeStatusSaved(MEMBER, true);
    expect(gold.state.live).toBeNull();
  });

  test('the lifetimes are the contract: the live key 120 s (the socket TTL, [DD §14]), the copy a day', () => {
    expect(PRESENCE_TTL_SECONDS).toBe(120);
    expect(PRESENCE_TTL_SECONDS).toBe(WS_CONNECTION_TTL_SECONDS);
    expect(PRESENCE_PREF_TTL_SECONDS).toBe(86_400);
  });

  test('"active now" is online only', () => {
    expect(PRESENCE_VALUES.filter((p) => isActiveNow(p))).toEqual(['online']);
    expect(isActiveNow(null)).toBe(false);
  });
});

describe('PUT /v1/me/status after commit', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  const put = (
    status: MemberStatusService,
    afterSave: (id: string, p: Presence) => Promise<void>,
    logger?: Logger,
  ) => {
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    mountStatusRoutes(app, { guards, status, afterSave, ...(logger ? { logger } : {}) });
    return app.request('/v1/me/status', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ presence: 'invisible' }),
    });
  };
  const okOwn = () => Promise.resolve({ presence_pref: 'online' as const, status_note: null });
  const ok: MemberStatusService = {
    set: (_id, input) => Promise.resolve({ presence: input.presence, note: null }),
    own: okOwn,
  };

  test('the live presence follows the saved status, after the save', async () => {
    const order: unknown[] = [];
    const status: MemberStatusService = {
      own: okOwn,
      set: (id, input) => {
        order.push(['set', id]);
        return ok.set(id, input);
      },
    };
    const response = await put(status, (id, presence) => {
      order.push(['after', id, presence]);
      return Promise.resolve();
    });
    expect(response.status).toBe(200);
    expect(order).toEqual([
      ['set', MEMBER],
      ['after', MEMBER, 'invisible'],
    ]);
  });

  test('a failing after-step leaves the saved status answering 200; a refused save never runs it', async () => {
    const warned: unknown[] = [];
    const logger = { warn: (...args: unknown[]) => warned.push(args) } as unknown as Logger;
    // P-1328: a canary in the message; the log line carries the error's name only.
    const failed = () =>
      Promise.reject(new Error('redis down canary.member@example.com +447700900123'));
    expect((await put(ok, failed, logger)).status).toBe(200);
    expect(warned).toEqual([
      ['live presence not updated after a status change', { error: 'Error' }],
    ]);
    expect(JSON.stringify(warned)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(warned)).not.toContain('447700900123');
    expect((await put(ok, () => Promise.reject('not an error'))).status).toBe(200);
    let ran = 0;
    const refused: MemberStatusService = {
      set: () => Promise.reject(new Error('rolled back')),
      own: okOwn,
    };
    const response = await put(refused, () => {
      ran += 1;
      return Promise.resolve();
    });
    expect(response.status).toBe(500);
    expect(ran).toBe(0);
  });
});
