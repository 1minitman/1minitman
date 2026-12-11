import { describe, expect, test } from 'bun:test';
import {
  AdminBroadcastCancelSchema,
  AdminBroadcastCreateSchema,
  AdminBroadcastListQuerySchema,
  AdminBroadcastPatchSchema,
  AdminBroadcastScheduleSchema,
  BROADCAST_CANCELLABLE,
  BROADCAST_CHANNELS,
  BROADCAST_ESTIMATE_MAX_AGE_MINUTES,
  BroadcastAudienceSchema,
  BroadcastContentSchema,
  BroadcastEstimateSchema,
} from './broadcasts';

// MOD-11-API-05a (GAP-MOD11-27 to -35): the admin broadcast bodies.

const reason = 'a synthetic reason';
const push = { en: { title: 'Hello', body: 'A synthetic message' } };
const draft = {
  name: 'Spring news',
  category_key: 'news',
  channels: ['push'],
  audience: {},
  content: { push },
  reason,
};
const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('broadcast audience (GAP-MOD11-27)', () => {
  test('an empty filter is every active member; each key narrows', () => {
    expect(ok(BroadcastAudienceSchema, {})).toBe(true);
    expect(
      ok(BroadcastAudienceSchema, {
        countries: ['NG'],
        city_ids: [12],
        roles: ['ACTIVE', 'SUPER'],
        plans: ['free', 'gold'],
        locales: ['en', 'pcm'],
        active_within_days: 30,
      }),
    ).toBe(true);
  });

  test('unknown keys, empty or repeated lists and bad values are refused', () => {
    expect(ok(BroadcastAudienceSchema, { gender: ['x'] })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { countries: [] })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { city_ids: [0] })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { countries: ['NG', 'NG'] })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { countries: ['Nigeria'] })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { plans: ['black_badge'] })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { roles: ['ADMIN'] })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { locales: ['de'] })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { active_within_days: 0 })).toBe(false);
    expect(ok(BroadcastAudienceSchema, { active_within_days: 366 })).toBe(false);
  });
});

describe('broadcast content (GAP-MOD11-28)', () => {
  test('every channel needs `en`; other locales are optional', () => {
    expect(ok(BroadcastContentSchema, { push })).toBe(true);
    expect(ok(BroadcastContentSchema, { push: { pcm: push.en } })).toBe(false);
    expect(ok(BroadcastContentSchema, { push: { ...push, fr: push.en } })).toBe(true);
    expect(ok(BroadcastContentSchema, { push: { ...push, de: push.en } })).toBe(false);
  });

  test('each channel has its own fields and bounds; SMS has none', () => {
    expect(
      ok(BroadcastContentSchema, { email: { en: { subject: 'Hi', body: 'Line one\nLine two' } } }),
    ).toBe(true);
    expect(ok(BroadcastContentSchema, { email: { en: push.en } })).toBe(false);
    expect(ok(BroadcastContentSchema, { push: { en: { title: 'x'.repeat(66), body: 'b' } } })).toBe(
      false,
    );
    expect(ok(BroadcastContentSchema, { sms: { en: { body: 'b' } } })).toBe(false);
  });
});

describe('broadcast drafts', () => {
  test('channels are push, e-mail and in-app only (GAP-MOD11-29)', () => {
    expect(BROADCAST_CHANNELS).toEqual(['push', 'email', 'in_app']);
    expect(ok(AdminBroadcastCreateSchema, { ...draft, channels: ['sms'] })).toBe(false);
    expect(ok(AdminBroadcastCreateSchema, { ...draft, channels: ['push', 'push'] })).toBe(false);
    expect(ok(AdminBroadcastCreateSchema, { ...draft, channels: [] })).toBe(false);
  });

  test('a create takes a template or content, never both or neither', () => {
    expect(AdminBroadcastCreateSchema.parse(draft)).toMatchObject({
      template_code: null,
      deep_link: null,
      scheduled_for: null,
    });
    const templated = { ...draft, content: undefined, template_code: 'N12' };
    expect(ok(AdminBroadcastCreateSchema, templated)).toBe(true);
    expect(ok(AdminBroadcastCreateSchema, { ...draft, template_code: 'N12' })).toBe(false);
    expect(ok(AdminBroadcastCreateSchema, { ...draft, content: undefined })).toBe(false);
    expect(ok(AdminBroadcastCreateSchema, { ...templated, template_code: 'X1' })).toBe(false);
  });

  test('content covers exactly the chosen channels', () => {
    expect(ok(AdminBroadcastCreateSchema, { ...draft, channels: ['push', 'email'] })).toBe(false);
    expect(
      ok(AdminBroadcastCreateSchema, {
        ...draft,
        content: { push, in_app: { en: { title: 't', body: 'b' } } },
      }),
    ).toBe(false);
  });

  test('a create needs a reason and refuses unknown fields', () => {
    const { reason: _drop, ...noReason } = draft;
    expect(ok(AdminBroadcastCreateSchema, noReason)).toBe(false);
    expect(ok(AdminBroadcastCreateSchema, { ...draft, status: 'sent' })).toBe(false);
    expect(ok(AdminBroadcastCreateSchema, { ...draft, approval_id: crypto.randomUUID() })).toBe(
      false,
    );
  });

  test('a patch takes any field and a reason; the source rule holds when both are given', () => {
    expect(ok(AdminBroadcastPatchSchema, { reason, name: 'Renamed' })).toBe(true);
    expect(ok(AdminBroadcastPatchSchema, { name: 'Renamed' })).toBe(false);
    expect(ok(AdminBroadcastPatchSchema, { reason, template_code: 'N12', content: null })).toBe(
      true,
    );
    expect(ok(AdminBroadcastPatchSchema, { reason, template_code: null, content: null })).toBe(
      false,
    );
    expect(ok(AdminBroadcastPatchSchema, { reason, channels: ['email'], content: { push } })).toBe(
      false,
    );
    expect(ok(AdminBroadcastPatchSchema, { reason, estimate: null })).toBe(false);
  });

  test('schedule and cancel take a reason; schedule may name an approver', () => {
    expect(ok(AdminBroadcastScheduleSchema, { reason })).toBe(true);
    expect(ok(AdminBroadcastScheduleSchema, { reason, approver_id: crypto.randomUUID() })).toBe(
      true,
    );
    expect(ok(AdminBroadcastScheduleSchema, {})).toBe(false);
    expect(ok(AdminBroadcastCancelSchema, { reason })).toBe(true);
    expect(ok(AdminBroadcastCancelSchema, { reason, now: true })).toBe(false);
  });

  test('the list filters by status and pages', () => {
    expect(AdminBroadcastListQuerySchema.parse({})).toEqual({ limit: 25 });
    expect(ok(AdminBroadcastListQuerySchema, { status: 'sent', limit: '100' })).toBe(true);
    expect(ok(AdminBroadcastListQuerySchema, { status: 'live' })).toBe(false);
    expect(ok(AdminBroadcastListQuerySchema, { limit: '101' })).toBe(false);
  });
});

describe('estimate and life cycle', () => {
  test('the estimate is 15 minutes fresh (GAP-MOD11-33 placeholder); sent and cancelled are final', () => {
    expect(BROADCAST_ESTIMATE_MAX_AGE_MINUTES).toBe(15);
    expect(BROADCAST_CANCELLABLE).toEqual(['draft', 'pending_approval', 'scheduled', 'sending']);
  });

  test('an estimate counts reach by channel and locale and each exclusion', () => {
    const zero = { push: 0, email: 0, in_app: 0 };
    const estimate = {
      computed_at: new Date().toISOString(),
      members: 3,
      recipients: { push: { en: 2, pcm: 1 }, email: {}, in_app: {} },
      excluded: {
        not_active: 1,
        opted_out: zero,
        unreachable: zero,
        no_marketing_consent: 0,
        suppressed: 0,
        daily_cap: 0,
      },
    };
    expect(ok(BroadcastEstimateSchema, estimate)).toBe(true);
    expect(ok(BroadcastEstimateSchema, { ...estimate, members: -1 })).toBe(false);
  });
});
