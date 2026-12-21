import { createMMKV } from 'react-native-mmkv';
import {
  createDiscoveryCalls,
  timeLeft,
  react,
  REACTION_OUTBOX_KIND,
  registerReactionSender,
  type DiscoveryCalls,
  type ReactionRequest,
  type ReactionResult,
} from './discovery';
import { AppError, clientError } from './errors';
import { createOutbox } from './outbox';
import { createKv } from './storage/kv';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));

// MOD-07-MOB-01 (P-0676): the deck's calls and the reaction path, online and kept offline.
const TARGET = '0190f0f0-0000-7000-8000-0000000000d1';
const CLIENT = '0190f0f0-0000-7000-8000-0000000000f9';
const AT = '2026-12-18T10:00:00.000Z';
const CARD = {
  user_id: TARGET,
  nickname: 'Amaka',
  age: 27,
  is_verified: true,
  photo_url: null,
  distance_band: 'Within 5 km',
  shared_specs: ['Books'],
  active_now: true,
};
const DECK = {
  tab: 'for_you',
  cards: [CARD],
  quota: { used: 1, limit: 30 },
  next_cursor: null,
};
const refusal = (reason: string) =>
  new AppError({
    reason,
    status: 402,
    requestId: 'req-1',
    retry: 'upgrade',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const outboxFor = () => {
  const box = createOutbox({ storage: createKv(createMMKV({ id: `deck-${Math.random()}` })) });
  box.setMember('usr_test');
  return box;
};

/**
 * A stand-in API: one reaction per `client_id`, as `record_reaction()` keeps it; a replay
 * returns the first outcome and writes nothing. `lose` drops the answer of the next request
 * after the server has recorded it (the connection fell on the way back).
 */
const server = () => {
  const recorded = new Map<string, ReactionRequest>();
  const state = { lose: false, offline: false };
  const calls: DiscoveryCalls = {
    deck: jest.fn(),
    undo: jest.fn(),
    match: jest.fn(),
    spec: jest.fn(),
    hide: jest.fn(),
    react: jest.fn(async (request: ReactionRequest): Promise<ReactionResult> => {
      if (state.offline) throw clientError('no_connection');
      const replayed = recorded.has(request.client_id);
      if (!replayed) recorded.set(request.client_id, request);
      if (state.lose) {
        state.lose = false;
        throw clientError('timeout');
      }
      return { reaction_id: request.client_id, replayed };
    }),
  };
  return { recorded, state, calls };
};

describe('discovery calls', () => {
  test('the deck by tab and cursor, a reaction, an undo', async () => {
    const GET = jest.fn(async () => ({ data: DECK }));
    const POST = jest
      .fn()
      .mockResolvedValueOnce({ data: { reaction_id: CLIENT, replayed: false, undo_until: AT } })
      .mockResolvedValueOnce({ data: { reaction_id: CLIENT } });
    const calls = createDiscoveryCalls({ GET, POST });
    expect(await calls.deck('for_you')).toEqual(DECK);
    expect(GET).toHaveBeenCalledWith('/v1/discovery/deck', {
      params: { query: { tab: 'for_you' } },
    });
    await calls.deck('international', 'c2');
    expect(GET).toHaveBeenLastCalledWith('/v1/discovery/deck', {
      params: { query: { tab: 'international', cursor: 'c2' } },
    });
    const request = {
      target_id: TARGET,
      kind: 'pass' as const,
      client_id: CLIENT,
      surface: 'for_you' as const,
    };
    expect(await calls.react(request)).toMatchObject({ undo_until: AT });
    expect(POST).toHaveBeenCalledWith('/v1/reactions', { body: request });
    await calls.undo(TARGET);
    expect(POST).toHaveBeenLastCalledWith('/v1/reactions/undo', { body: { target_id: TARGET } });
  });
});

describe('D5 (P-0677)', () => {
  test('the match is read by its id', async () => {
    const view = {
      id: CLIENT,
      kind: 'match',
      status: 'active',
      intro_session_id: null,
      intro_expires_at: AT,
      created_at: AT,
      other: CARD,
      intro_status: null,
      decide_by: null,
    };
    const GET = jest.fn(async () => ({ data: view }));
    expect(await createDiscoveryCalls({ GET, POST: jest.fn() }).match(CLIENT)).toEqual(view);
    expect(GET).toHaveBeenCalledWith('/v1/matches/{id}', { params: { path: { id: CLIENT } } });
  });

  test('the time left reads in whole hours and minutes, never below zero', () => {
    const now = Date.parse(AT);
    expect(timeLeft('2026-12-19T09:41:30.000Z', now)).toEqual({ hours: 23, minutes: 41 });
    expect(timeLeft('2026-12-18T10:05:00.000Z', now)).toEqual({ hours: 0, minutes: 5 });
    expect(timeLeft('2026-12-18T09:00:00.000Z', now)).toEqual({ hours: 0, minutes: 0 });
  });
});

describe('D4 (P-0678)', () => {
  test('the profile by member id, and hide', async () => {
    const profile = {
      user_id: TARGET,
      nickname: 'Amaka',
      age: 27,
      is_verified: true,
      intention: null,
      photo_urls: [],
      interests: [],
      bio: null,
      distance_band: null,
      shared_specs: [],
      // P-0786: D4's clip and prompts (GAP-MOD07-12).
      clip: null,
      prompts: [],
    };
    const GET = jest.fn(async () => ({ data: profile }));
    const POST = jest.fn(async () => ({ data: undefined }));
    const calls = createDiscoveryCalls({ GET, POST });
    expect(await calls.spec(TARGET)).toEqual(profile);
    expect(GET).toHaveBeenCalledWith('/v1/specs/{userId}', {
      params: { path: { userId: TARGET } },
    });
    await calls.hide(TARGET);
    expect(POST).toHaveBeenCalledWith('/v1/specs/{userId}/hide', {
      params: { path: { userId: TARGET } },
    });
  });
});

describe('react', () => {
  test('online: sent at once with a client id made on the device', async () => {
    const api = server();
    const outcome = await react(CARD, 'like', 'for_you', {
      calls: api.calls,
      outbox: outboxFor(),
      id: () => CLIENT,
    });
    expect(outcome).toEqual({ sent: true, result: { reaction_id: CLIENT, replayed: false } });
    expect([...api.recorded.keys()]).toEqual([CLIENT]);
  });

  test('a refusal is thrown and nothing is kept', async () => {
    const box = outboxFor();
    const calls = {
      ...server().calls,
      react: jest.fn().mockRejectedValue(refusal('quota_exhausted')),
    };
    await expect(react(CARD, 'like', 'for_you', { calls, outbox: box })).rejects.toMatchObject({
      reason: 'quota_exhausted',
    });
    expect(box.pending()).toEqual([]);
  });

  test('offline it is kept under the same client id; after reconnect exactly one is sent', async () => {
    const api = server();
    const box = outboxFor();
    registerReactionSender(box, api.calls);
    api.state.offline = true;
    expect(
      await react(CARD, 'like', 'for_you', { calls: api.calls, outbox: box, id: () => CLIENT }),
    ).toEqual({
      sent: false,
      queued: true,
    });
    expect(box.pending()).toMatchObject([
      {
        id: CLIENT,
        kind: REACTION_OUTBOX_KIND,
        payload: { target_id: TARGET, kind: 'like', surface: 'for_you' },
      },
    ]);
    expect(api.recorded.size).toBe(0);
    api.state.offline = false;
    await box.flush();
    expect([...api.recorded.entries()]).toEqual([
      [CLIENT, { target_id: TARGET, kind: 'like', surface: 'for_you', client_id: CLIENT }],
    ]);
    expect(box.pending()).toEqual([]);
  });

  test('an answer lost after the server recorded it: the replay is the same reaction, not a second', async () => {
    const api = server();
    const box = outboxFor();
    registerReactionSender(box, api.calls);
    api.state.lose = true;
    expect(
      (
        await react(CARD, 'somewhat', 'for_you', {
          calls: api.calls,
          outbox: box,
          id: () => CLIENT,
        })
      ).sent,
    ).toBe(false);
    expect(api.recorded.size).toBe(1);
    await box.flush();
    expect(api.recorded.size).toBe(1);
    expect(jest.mocked(api.calls.react).mock.calls.map(([r]) => r.client_id)).toEqual([
      CLIENT,
      CLIENT,
    ]);
    expect(await jest.mocked(api.calls.react).mock.results[1]!.value).toEqual({
      reaction_id: CLIENT,
      replayed: true,
    });
  });

  test('when the device cannot keep it, it says it was not queued', async () => {
    const box = outboxFor();
    box.setMember(null);
    const api = server();
    api.state.offline = true;
    expect(await react(CARD, 'pass', 'for_you', { calls: api.calls, outbox: box })).toEqual({
      sent: false,
      queued: false,
    });
  });
});
