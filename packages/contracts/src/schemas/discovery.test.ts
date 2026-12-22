import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import {
  AdminSpotlightActionSchema,
  AdminSpotlightQuerySchema,
  DeckQuerySchema,
  DeckSchema,
  LikeItemSchema,
  LikesFilterSchema,
  LikesQuerySchema,
  MATCH_CREATED_EVENT,
  MatchCreatedDataSchema,
  MAYBE_CREATED_EVENT,
  MaybeCreatedDataSchema,
  MemberStatusSchema,
  ReactionRequestSchema,
  ReactionResultSchema,
  ReactionTargetSchema,
  SpecProfilePromptSchema,
  SpotlightOptOutSchema,
} from './discovery';
import { discoveryDeckRoute, reactionCreateRoute } from '../routes/discovery';
import { ProblemSchema } from './problem';
import { DirectSpecRequestSchema } from './messaging';
import { EVENT_TYPE_PATTERN } from './realtime';

const ok = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

const ID = '01890000-0000-7000-8000-000000000001';
const ID2 = '01890000-0000-7000-8000-000000000002';
const AT = '2026-12-12T10:00:00.000Z';

const card = {
  user_id: ID,
  nickname: 'Zara',
  age: 27,
  is_verified: true,
  photo_url: 'https://media.example.test/a.jpg',
  distance_band: null,
  shared_specs: [],
  active_now: false,
};

describe('reactions', () => {
  const request = { target_id: ID, kind: 'like', client_id: ID2, surface: 'for_you' };

  test('the request takes the four fields, snake_case, and nothing else', () => {
    expect(ok(ReactionRequestSchema, request)).toBe(true);
    expect(ok(ReactionRequestSchema, { ...request, extra: 1 })).toBe(false);
    expect(ok(ReactionRequestSchema, { ...request, kind: 'super_like' })).toBe(false);
    expect(ok(ReactionRequestSchema, { ...request, surface: 'feed' })).toBe(false);
    const { client_id: _omit, ...noClient } = request;
    expect(ok(ReactionRequestSchema, noClient)).toBe(false);
    expect(ok(ReactionRequestSchema, { ...noClient, clientId: ID2 })).toBe(false);
  });

  test('the result without a match, with undo_until for a Pass', () => {
    expect(ok(ReactionResultSchema, { reaction_id: ID, replayed: false })).toBe(true);
    expect(ok(ReactionResultSchema, { reaction_id: ID, replayed: true, undo_until: AT })).toBe(
      true,
    );
  });

  test('the result with a match or maybe', () => {
    for (const kind of ['match', 'maybe']) {
      expect(
        ok(ReactionResultSchema, {
          reaction_id: ID,
          replayed: false,
          match: { id: ID2, kind, intro_session_id: ID },
        }),
      ).toBe(true);
    }
    expect(
      ok(ReactionResultSchema, {
        reaction_id: ID,
        replayed: false,
        match: { id: ID2, kind: 'crush', intro_session_id: null },
      }),
    ).toBe(false);
  });

  test('undo and rewind take only target_id', () => {
    expect(ok(ReactionTargetSchema, { target_id: ID })).toBe(true);
    expect(ok(ReactionTargetSchema, { target_id: ID, via: 'rewind' })).toBe(false);
  });
  test('a reaction at the daily cap is a documented 402, as on the deck (MOD-07-API-03)', () => {
    const responses = reactionCreateRoute.responses as Record<number, unknown>;
    expect(responses[402]).toBeDefined();
    expect(responses[402]).toEqual((discoveryDeckRoute.responses as Record<number, unknown>)[402]);
    expect(reactionCreateRoute.description).toContain('402 `quota_exhausted`');
    const body = {
      type: 'https://errors.1minitman.com/quota_exhausted',
      title: 'Quota exhausted',
      status: 402,
      instance: '/v1/reactions',
      request_id: ID,
      reason: 'quota_exhausted',
      upsell: 'B0',
      limit: 25,
      used: 25,
    };
    expect(ok(ProblemSchema, body)).toBe(true);
  });
});

describe('the deck', () => {
  const base = { tab: 'for_you', cards: [card], quota: { used: 7, limit: 25 }, next_cursor: null };

  test('the tab defaults to for_you and must be a D1 tab', () => {
    expect(DeckQuerySchema.parse({}).tab).toBe('for_you');
    expect(ok(DeckQuerySchema, { tab: 'spotlight' })).toBe(false);
  });

  test('without the optional blocks; no limit is null', () => {
    expect(ok(DeckSchema, base)).toBe(true);
    expect(ok(DeckSchema, { ...base, quota: { used: 40, limit: null } })).toBe(true);
  });

  test('with scarcity, empty and opening soon', () => {
    expect(
      ok(DeckSchema, {
        ...base,
        scarcity: {
          specs_left: 3,
          joined_this_week: 12,
          city_id: 4,
          city_name: 'Lagos',
          suggested_distance_km: null,
        },
      }),
    ).toBe(true);
    expect(
      ok(DeckSchema, {
        ...base,
        cards: [],
        empty: {
          reason: 'no_candidates',
          filters: { max_distance_km: 25, age_min: 21, age_max: 35 },
        },
      }),
    ).toBe(true);
    expect(
      ok(DeckSchema, {
        ...base,
        tab: 'international',
        cards: [],
        opening_soon: { waitlist_count: 120 },
      }),
    ).toBe(true);
    expect(ok(DeckSchema, { ...base, empty: { reason: 'tired', filters: {} } })).toBe(false);
  });

  test('at most 10 cards', () => {
    expect(ok(DeckSchema, { ...base, cards: Array.from({ length: 11 }, () => card) })).toBe(false);
  });
});

describe('likes', () => {
  test('kinds is a comma list of like, somewhat, direct', () => {
    expect(ok(LikesQuerySchema, { direction: 'received', kinds: 'like,somewhat' })).toBe(true);
    expect(ok(LikesQuerySchema, { direction: 'received', kinds: 'like,poke' })).toBe(false);
    expect(ok(LikesQuerySchema, { direction: 'both' })).toBe(false);
  });

  test('a blurred item carries no identity', () => {
    const blurred = {
      blurred: true,
      blurred_photo_url: null,
      kind: 'somewhat',
      created_at: AT,
    };
    expect(ok(LikeItemSchema, blurred)).toBe(true);
    const parsed = LikeItemSchema.parse({ ...blurred, user_id: ID, nickname: 'Zara' });
    expect('user_id' in parsed).toBe(false);
    expect('nickname' in parsed).toBe(false);
  });

  test('the filter needs at least one kind and is strict', () => {
    expect(ok(LikesFilterSchema, { sort: 'near', kinds: ['like'] })).toBe(true);
    expect(ok(LikesFilterSchema, { sort: 'near', kinds: [] })).toBe(false);
    expect(ok(LikesFilterSchema, { sort: 'oldest', kinds: ['like'] })).toBe(false);
    expect(ok(LikesFilterSchema, { sort: 'near', kinds: ['like'], extra: 1 })).toBe(false);
  });
});

describe('status and Spotlight', () => {
  test('the note is at most 40 characters; presence is presence_t', () => {
    expect(ok(MemberStatusSchema, { presence: 'away', note: 'At the gym' })).toBe(true);
    expect(ok(MemberStatusSchema, { presence: 'invisible' })).toBe(true);
    expect(ok(MemberStatusSchema, { presence: 'online', note: 'x'.repeat(41) })).toBe(false);
    expect(ok(MemberStatusSchema, { presence: 'busy' })).toBe(false);
    expect(ok(MemberStatusSchema, { presence: 'online', mood: 'ok' })).toBe(false);
  });

  test('the opt-out is strict', () => {
    expect(ok(SpotlightOptOutSchema, { opt_out: true })).toBe(true);
    expect(ok(SpotlightOptOutSchema, { opt_out: true, x: 1 })).toBe(false);
  });

  test('admin: week and city are required; skip and cancel need a reason', () => {
    expect(ok(AdminSpotlightQuerySchema, { week: '2026-12-07', city_id: '4' })).toBe(true);
    expect(ok(AdminSpotlightQuerySchema, { week: '2026-12-07' })).toBe(false);
    expect(ok(AdminSpotlightActionSchema, { reason: 'Member asked to pause' })).toBe(true);
    expect(ok(AdminSpotlightActionSchema, {})).toBe(false);
  });
});

describe('realtime events', () => {
  test('the names follow the event pattern', () => {
    expect(MATCH_CREATED_EVENT).toMatch(EVENT_TYPE_PATTERN);
    expect(MAYBE_CREATED_EVENT).toMatch(EVENT_TYPE_PATTERN);
  });

  test('each payload pins its kind and is strict', () => {
    const data = { match_id: ID, intro_session_id: ID2, intro_expires_at: AT };
    expect(ok(MatchCreatedDataSchema, { ...data, kind: 'match' })).toBe(true);
    expect(ok(MatchCreatedDataSchema, { ...data, kind: 'maybe' })).toBe(false);
    expect(ok(MaybeCreatedDataSchema, { ...data, kind: 'maybe' })).toBe(true);
    expect(ok(MaybeCreatedDataSchema, { ...data, kind: 'maybe', other: card })).toBe(false);
  });
});

describe('the spec profile prompt (P-0839, GAP-MOD08-66)', () => {
  const prompt = {
    id: ID2,
    position: 1,
    prompt_id: 4,
    text_key: 'prompt.weekend',
    kind: 'text',
    text: 'Hiking',
    voice_url: null,
    voice_url_expires_at: null,
    voice_duration_ms: null,
  };

  test('carries the answer id, a uuid, which a Direct Spec takes as prompt_answer_id', () => {
    expect(ok(SpecProfilePromptSchema, prompt)).toBe(true);
    const { id: _id, ...withoutId } = prompt;
    expect(ok(SpecProfilePromptSchema, withoutId)).toBe(false);
    expect(ok(SpecProfilePromptSchema, { ...prompt, id: '4' })).toBe(false);
    const parsed = SpecProfilePromptSchema.parse(prompt);
    expect(
      ok(DirectSpecRequestSchema, {
        target_id: ID,
        note: 'Same here',
        prompt_answer_id: parsed.id,
      }),
    ).toBe(true);
  });
});
