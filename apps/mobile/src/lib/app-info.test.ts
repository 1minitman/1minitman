import { isDevelopmentEnv, readAppEnv, readPlatform } from './app-info';

describe('readAppEnv', () => {
  it.each(['local', 'dev', 'demo', 'staging', 'production'] as const)('accepts %s', (appEnv) => {
    expect(readAppEnv({ appEnv })).toBe(appEnv);
  });

  it('says unknown, never another environment, when the build carries none or a bad one', () => {
    expect(readAppEnv(undefined)).toBe('unknown');
    expect(readAppEnv({})).toBe('unknown');
    expect(readAppEnv({ appEnv: 'moon' })).toBe('unknown');
  });
});

describe('isDevelopmentEnv', () => {
  it('is true on a developer machine only', () => {
    expect(isDevelopmentEnv('local')).toBe(true);
    expect(isDevelopmentEnv('dev')).toBe(true);
    expect(isDevelopmentEnv('staging')).toBe(false);
    expect(isDevelopmentEnv('production')).toBe(false);
    expect(isDevelopmentEnv('unknown')).toBe(false);
  });
});

describe('readPlatform', () => {
  it('sends only the platforms the API knows', () => {
    expect(readPlatform('ios')).toBe('ios');
    expect(readPlatform('android')).toBe('android');
    expect(readPlatform('web')).toBeUndefined();
  });
});
