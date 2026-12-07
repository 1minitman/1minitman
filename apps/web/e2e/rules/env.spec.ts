import { expect, test } from '@playwright/test';
import { parseEnv } from '../../src/lib/env-schema';

test.describe('parseEnv', () => {
  test('no settings at all: the local API, reporting off', () => {
    for (const raw of [
      undefined,
      {},
      { VITE_API_URL: '', VITE_SENTRY_DSN: '', VITE_APP_ENV: '', VITE_RELEASE: '' },
    ]) {
      expect(parseEnv(raw)).toEqual({
        apiUrl: 'http://localhost:4000',
        sentryDsn: undefined,
        appEnv: 'local',
        release: undefined,
      });
    }
  });

  test('a hosted build with every setting', () => {
    expect(
      parseEnv({
        VITE_API_URL: 'https://api.example',
        VITE_SENTRY_DSN: 'https://key@sentry.example/1',
        VITE_APP_ENV: 'production',
        VITE_RELEASE: 'abc123',
      }),
    ).toEqual({
      apiUrl: 'https://api.example',
      sentryDsn: 'https://key@sentry.example/1',
      appEnv: 'production',
      release: 'abc123',
    });
  });

  for (const appEnv of ['staging', 'production']) {
    test(`${appEnv} must name its API`, () => {
      expect(() => parseEnv({ VITE_APP_ENV: appEnv })).toThrow(/VITE_API_URL/);
    });
    test(`${appEnv} must call its API over https`, () => {
      expect(() => parseEnv({ VITE_APP_ENV: appEnv, VITE_API_URL: 'http://api.example' })).toThrow(
        /VITE_API_URL/,
      );
    });
  }

  test('an address that is not http or https is refused', () => {
    expect(() => parseEnv({ VITE_API_URL: 'ftp://api.example' })).toThrow(/VITE_API_URL/);
    expect(() => parseEnv({ VITE_SENTRY_DSN: 'javascript:alert(1)' })).toThrow(/VITE_SENTRY_DSN/);
  });

  test('an unknown environment is refused', () => {
    expect(() => parseEnv({ VITE_APP_ENV: 'demo' })).toThrow(/VITE_APP_ENV/);
  });
});
