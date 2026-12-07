import { readEnv } from './env';

describe('readEnv', () => {
  it('reads the API address and leaves crash reporting off when no DSN is set', () => {
    expect(readEnv({ EXPO_PUBLIC_API_URL: 'http://localhost:4000' })).toEqual({
      apiUrl: 'http://localhost:4000',
      sentryDsn: undefined,
    });
  });

  it('treats an empty DSN (a copied .env.example) as not set', () => {
    const env = readEnv({
      EXPO_PUBLIC_API_URL: 'http://localhost:4000',
      EXPO_PUBLIC_SENTRY_DSN: ' ',
    });
    expect(env.sentryDsn).toBeUndefined();
  });

  it('keeps a DSN that is set', () => {
    const env = readEnv({
      EXPO_PUBLIC_API_URL: 'https://api.example.test',
      EXPO_PUBLIC_SENTRY_DSN: 'https://key@o1.ingest.example.test/1',
    });
    expect(env.sentryDsn).toBe('https://key@o1.ingest.example.test/1');
  });

  it('names the setting that is missing', () => {
    expect(() => readEnv({})).toThrow('EXPO_PUBLIC_API_URL');
  });

  it('refuses a value that is not an address', () => {
    expect(() =>
      readEnv({ EXPO_PUBLIC_API_URL: 'http://localhost:4000', EXPO_PUBLIC_SENTRY_DSN: 'nope' }),
    ).toThrow('EXPO_PUBLIC_SENTRY_DSN');
  });
});
