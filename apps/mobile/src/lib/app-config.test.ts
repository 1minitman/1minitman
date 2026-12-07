import { resolveAppEnv } from '../../app.config';

describe('resolveAppEnv', () => {
  it.each(['local', 'dev', 'demo', 'staging', 'production'])('accepts %s', (name) => {
    expect(resolveAppEnv({ APP_ENV: name })).toBe(name);
  });

  it('refuses to build when the environment is not set, instead of assuming local', () => {
    expect(() => resolveAppEnv({})).toThrow('APP_ENV is not set');
    expect(() => resolveAppEnv({ APP_ENV: ' ' })).toThrow('APP_ENV is not set');
  });

  it('refuses a name it does not know', () => {
    expect(() => resolveAppEnv({ APP_ENV: 'prod' })).toThrow('is not one of');
  });

  it('refuses local on EAS Build, where the simulator-only app id must never be used', () => {
    expect(() => resolveAppEnv({ APP_ENV: 'local', EAS_BUILD: 'true' })).toThrow('on EAS Build');
    expect(resolveAppEnv({ APP_ENV: 'staging', EAS_BUILD: 'true' })).toBe('staging');
  });
});
