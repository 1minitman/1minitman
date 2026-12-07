import { readAppEnv, readPlatform } from './app-info';

describe('readAppEnv', () => {
  it.each(['local', 'dev', 'demo', 'staging', 'production'] as const)('accepts %s', (appEnv) => {
    expect(readAppEnv({ appEnv })).toBe(appEnv);
  });

  it('falls back to local when the build carries no environment or an unknown one', () => {
    expect(readAppEnv(undefined)).toBe('local');
    expect(readAppEnv({ appEnv: 'moon' })).toBe('local');
  });
});

describe('readPlatform', () => {
  it('sends only the platforms the API knows', () => {
    expect(readPlatform('ios')).toBe('ios');
    expect(readPlatform('android')).toBe('android');
    expect(readPlatform('web')).toBeUndefined();
  });
});
