import { describe, expect, test } from 'bun:test';
import { MEMBER_PLAN_CHOICES_ROUTES } from '../routes/member-plan-choices';
import {
  INTERNATIONAL_COUNTRIES_MAX,
  InternationalPutSchema,
  LAPSE_KEPT_MEDIA_MAX,
  LapseChoicesPutSchema,
  SAFETY_BRIEFING_CARDS,
  SafetyBriefingAckPutSchema,
} from './member-plan-choices';

// MOD-10-API-07 (P-0514): the request bodies of BL6, GD2 and GD3, and the routes' place.

const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('member billing bodies', () => {
  test('lapse choices: ids, each once, at most the media ceiling; both lists required; nothing else', () => {
    const many = Array.from({ length: LAPSE_KEPT_MEDIA_MAX + 1 }, (_, i) => id(i + 1));
    expect([
      ok(LapseChoicesPutSchema, { kept_media_ids: [id(1)], kept_conversation_ids: [] }),
      ok(LapseChoicesPutSchema, { kept_media_ids: [], kept_conversation_ids: [id(2)] }),
      ok(LapseChoicesPutSchema, { kept_media_ids: [id(1), id(1)], kept_conversation_ids: [] }),
      ok(LapseChoicesPutSchema, { kept_media_ids: many, kept_conversation_ids: [] }),
      ok(LapseChoicesPutSchema, { kept_media_ids: ['not-a-uuid'], kept_conversation_ids: [] }),
      ok(LapseChoicesPutSchema, { kept_media_ids: [] }),
      ok(LapseChoicesPutSchema, { kept_media_ids: [], kept_conversation_ids: [], extra: 1 }),
    ]).toEqual([true, true, false, false, false, false, false]);
  });

  test('international: ISO countries, each once, at most five; an empty list clears', () => {
    expect([
      INTERNATIONAL_COUNTRIES_MAX,
      ok(InternationalPutSchema, { countries: ['NG', 'GH'] }),
      ok(InternationalPutSchema, { countries: [] }),
      ok(InternationalPutSchema, { countries: ['NG', 'NG'] }),
      ok(InternationalPutSchema, { countries: ['ng'] }),
      ok(InternationalPutSchema, { countries: ['NG', 'GH', 'KE', 'CI', 'GB', 'US'] }),
    ]).toEqual([5, true, true, false, false, false]);
  });

  test('safety briefing: cards 1 to 4, each once; a positive integer version', () => {
    expect([
      SAFETY_BRIEFING_CARDS,
      ok(SafetyBriefingAckPutSchema, { cards_viewed: [1, 2, 3, 4], briefing_version: 1 }),
      ok(SafetyBriefingAckPutSchema, { cards_viewed: [2], briefing_version: 7 }),
      ok(SafetyBriefingAckPutSchema, { cards_viewed: [1, 1], briefing_version: 1 }),
      ok(SafetyBriefingAckPutSchema, { cards_viewed: [0], briefing_version: 1 }),
      ok(SafetyBriefingAckPutSchema, { cards_viewed: [5], briefing_version: 1 }),
      ok(SafetyBriefingAckPutSchema, { cards_viewed: [], briefing_version: 1 }),
      ok(SafetyBriefingAckPutSchema, { cards_viewed: [1], briefing_version: 0 }),
      ok(SafetyBriefingAckPutSchema, { cards_viewed: [1], briefing_version: 1.5 }),
    ]).toEqual([[1, 2, 3, 4], true, true, false, false, false, false, false, false]);
  });

  test('the three member routes, no rate-limit policy named yet (GAP-MOD10-09)', () => {
    expect(
      MEMBER_PLAN_CHOICES_ROUTES.map((route) => ({
        call: `${route.method.toUpperCase()} ${route.path}`,
        policy: (route as Record<string, unknown>)['x-rate-limit-policy'],
      })),
    ).toEqual([
      { call: 'PUT /me/lapse-choices', policy: null },
      { call: 'PUT /me/international', policy: null },
      { call: 'POST /me/safety-briefing/ack', policy: null },
    ]);
  });
});
