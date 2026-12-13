import { describe, expect, test } from 'bun:test';
import { ProfilePatchSchema } from './member-profile';

// MOD-04-API-01 (P-0384): the profile change's own rules, in the package that defines them (the
// per-file coverage floor counts this package's tests only).
describe('the profile change (PATCH /v1/me/profile)', () => {
  test('names at least one known field; null clears a nullable one', () => {
    expect(ProfilePatchSchema.safeParse({ bio: 'Hello' }).success).toBe(true);
    expect(ProfilePatchSchema.safeParse({ height_cm: null }).success).toBe(true);
    expect(ProfilePatchSchema.safeParse({}).success).toBe(false);
    expect(ProfilePatchSchema.safeParse({ nickname: 'Ada' }).success).toBe(false);
  });

  test('languages: each once, at most six; an empty list is "prefer not to say"', () => {
    expect(ProfilePatchSchema.safeParse({ languages: ['en', 'yo'] }).success).toBe(true);
    expect(ProfilePatchSchema.safeParse({ languages: [] }).success).toBe(true);
    const twice = ProfilePatchSchema.safeParse({ languages: ['en', 'en'] });
    expect(twice.success).toBe(false);
    expect(twice.error?.issues[0]).toMatchObject({
      message: 'A language is listed twice',
      path: ['languages'],
    });
    expect(
      ProfilePatchSchema.safeParse({ languages: ['en', 'yo', 'ig', 'ha', 'fr', 'de', 'es'] })
        .success,
    ).toBe(false);
  });
});
