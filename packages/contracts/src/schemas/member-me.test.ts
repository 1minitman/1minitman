import { describe, expect, test } from 'bun:test';
import { MeEntitlementsSchema, MemberSettingsUpdateSchema } from './member-me';

describe('member account schemas (MOD-03-API-08)', () => {
  test('a settings change names at least one known field', () => {
    expect(MemberSettingsUpdateSchema.safeParse({ theme: 'dark' }).success).toBe(true);
    expect(MemberSettingsUpdateSchema.safeParse({ reduce_motion: null }).success).toBe(true);
    expect(MemberSettingsUpdateSchema.safeParse({}).success).toBe(false);
    expect(MemberSettingsUpdateSchema.safeParse({ theme: 'oled' }).success).toBe(false);
    expect(MemberSettingsUpdateSchema.safeParse({ quiet_hours_end: '07:00' }).success).toBe(false);
  });
  test('an entitlement is a flag, a whole number or null (unlimited)', () => {
    const base = { role: 'BASIC', plan: 'free', is_verified: false, is_restricted: false };
    const ok = { 'chat.full': false, 'media.photos_max': 6, 'chat.open_conversations': null };
    expect(MeEntitlementsSchema.safeParse({ ...base, entitlements: ok }).success).toBe(true);
    expect(
      MeEntitlementsSchema.safeParse({ ...base, entitlements: { 'media.photos_max': 1.5 } })
        .success,
    ).toBe(false);
  });
});
