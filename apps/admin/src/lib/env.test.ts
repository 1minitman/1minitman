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

// P-1088: the console's own Sentry project; empty or absent turns reporting off.
describe('error reporting settings', () => {
  const base = { VITE_API_URL: 'http://localhost:4000' };

  it('an empty or absent DSN and release mean off, never an error', () => {
    for (const extra of [{}, { VITE_ADMIN_SENTRY_DSN: '', VITE_RELEASE: '' }]) {
      const parsed = EnvSchema.safeParse({ ...base, ...extra });
      expect(parsed.success).toBe(true);
      expect(parsed.data?.VITE_ADMIN_SENTRY_DSN).toBeUndefined();
      expect(parsed.data?.VITE_RELEASE).toBeUndefined();
    }
  });

  it('keeps a DSN and a release; refuses a DSN that is not a web address', () => {
    const parsed = EnvSchema.safeParse({
      ...base,
      VITE_ADMIN_SENTRY_DSN: 'https://publickey@sentry.example.invalid/2',
      VITE_RELEASE: 'abc123',
    });
    expect(parsed.data?.VITE_ADMIN_SENTRY_DSN).toBe('https://publickey@sentry.example.invalid/2');
    expect(parsed.data?.VITE_RELEASE).toBe('abc123');
    expect(EnvSchema.safeParse({ ...base, VITE_ADMIN_SENTRY_DSN: 'not a url' }).success).toBe(
      false,
    );
    expect(
      EnvSchema.safeParse({ ...base, VITE_ADMIN_SENTRY_DSN: 'ftp://sentry.example.invalid/2' })
        .success,
    ).toBe(false);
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
