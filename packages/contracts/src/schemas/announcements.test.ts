import { describe, expect, test } from 'bun:test';
import {
  ANNOUNCEMENT_PLACEMENTS,
  ANNOUNCEMENT_PUBLISHED_FIELDS,
  ANNOUNCEMENT_STATUSES,
  AdminAnnouncementCreateSchema,
  AdminAnnouncementListQuerySchema,
  AdminAnnouncementPatchSchema,
  AnnouncementAudienceSchema,
} from './announcements';

// MOD-11-API-05c (GAP-MOD11-41 to -48): the announcement bodies.

const reason = 'a synthetic reason';
const draft = {
  title_key: 'announce.spring.title',
  body_key: 'announce.spring.body',
  placement: ['home_banner'],
  audience: { countries: ['NG'] },
  starts_at: '2026-12-20T08:00:00Z',
  reason,
};
const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('announcement constants', () => {
  test('follow the table', () => {
    expect(ANNOUNCEMENT_PLACEMENTS).toEqual(['home_banner', 'inbox']);
    expect(ANNOUNCEMENT_STATUSES).toEqual(['draft', 'published', 'archived']);
    expect(ANNOUNCEMENT_PUBLISHED_FIELDS).toEqual(['ends_at', 'priority', 'dismissible']);
  });
});

describe('AnnouncementAudienceSchema (GAP-MOD11-41)', () => {
  test('{} is every member; each broadcast key but active_within_days narrows', () => {
    expect(ok(AnnouncementAudienceSchema, {})).toBe(true);
    expect(
      ok(AnnouncementAudienceSchema, {
        countries: ['NG'],
        city_ids: [1],
        roles: ['BASIC'],
        plans: ['free'],
        locales: ['pcm'],
      }),
    ).toBe(true);
    expect(ok(AnnouncementAudienceSchema, { active_within_days: 7 })).toBe(false);
    expect(ok(AnnouncementAudienceSchema, { city: 'Lagos' })).toBe(false);
    expect(ok(AnnouncementAudienceSchema, { countries: [] })).toBe(false);
  });
});

describe('AdminAnnouncementCreateSchema', () => {
  test('fills the table defaults', () => {
    const parsed = AdminAnnouncementCreateSchema.parse(draft);
    expect(parsed).toMatchObject({
      cta_label_key: null,
      cta_deep_link: null,
      ends_at: null,
      dismissible: true,
      priority: 3,
    });
  });

  test('takes both CTA fields or neither', () => {
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, cta_label_key: 'announce.cta' })).toBe(
      false,
    );
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, cta_deep_link: 'discover' })).toBe(false);
    expect(
      ok(AdminAnnouncementCreateSchema, {
        ...draft,
        cta_label_key: 'announce.cta',
        cta_deep_link: 'discover',
      }),
    ).toBe(true);
  });

  test('refuses a bad placement, priority, key, a missing reason and an unknown field', () => {
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, placement: [] })).toBe(false);
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, placement: ['inbox', 'inbox'] })).toBe(
      false,
    );
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, placement: ['modal'] })).toBe(false);
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, priority: 0 })).toBe(false);
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, priority: 6 })).toBe(false);
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, title_key: 'Not a key' })).toBe(false);
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, reason: undefined })).toBe(false);
    expect(ok(AdminAnnouncementCreateSchema, { ...draft, status: 'published' })).toBe(false);
  });
});

describe('AdminAnnouncementPatchSchema', () => {
  test('takes fields or a status, each with a reason', () => {
    expect(ok(AdminAnnouncementPatchSchema, { priority: 1, reason })).toBe(true);
    expect(ok(AdminAnnouncementPatchSchema, { status: 'published', reason })).toBe(true);
    expect(ok(AdminAnnouncementPatchSchema, { status: 'archived', reason })).toBe(true);
    expect(ok(AdminAnnouncementPatchSchema, { status: 'draft', reason })).toBe(false);
    expect(ok(AdminAnnouncementPatchSchema, { priority: 1 })).toBe(false);
    expect(ok(AdminAnnouncementPatchSchema, { created_by: null, reason })).toBe(false);
  });
});

describe('the list query', () => {
  test('filters by status and placement only', () => {
    expect(ok(AdminAnnouncementListQuerySchema, { status: 'draft', placement: 'inbox' })).toBe(
      true,
    );
    expect(ok(AdminAnnouncementListQuerySchema, { status: 'scheduled' })).toBe(false);
  });
});
