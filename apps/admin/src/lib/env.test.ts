import { describe, expect, it } from 'vitest';
import { EnvSchema, showsDesignGallery } from './env';

describe('settings', () => {
  it('accepts a missing or empty environment', () => {
    expect(EnvSchema.safeParse({ VITE_API_URL: 'http://localhost:4000' }).success).toBe(true);
    expect(
      EnvSchema.safeParse({ VITE_API_URL: 'http://localhost:4000', VITE_APP_ENV: '' }).success,
    ).toBe(true);
  });

  it('refuses an environment it does not know and a missing API address', () => {
    expect(
      EnvSchema.safeParse({ VITE_API_URL: 'http://localhost:4000', VITE_APP_ENV: 'prod' }).success,
    ).toBe(false);
    expect(EnvSchema.safeParse({}).success).toBe(false);
  });
});

describe('showsDesignGallery', () => {
  it.each([
    ['local', true],
    ['dev', true],
    ['staging', true],
    ['demo', false],
    ['production', false],
    // A build that was not told its environment keeps the gallery hidden.
    ['', false],
    [undefined, false],
  ] as const)('a build for "%s" shows it: %s', (environment, shown) => {
    expect(showsDesignGallery(environment, false)).toBe(shown);
  });

  it('the dev server always shows it', () => {
    expect(showsDesignGallery(undefined, true)).toBe(true);
    expect(showsDesignGallery('production', true)).toBe(true);
  });
});
