import { describe, expect, test } from 'bun:test';
import { LocalLoginsRefusedError, shouldCreateLocalLogins } from './local-logins';

const LOCAL_URL = 'postgres://minitman:minitman@localhost:5432/minitman';
const HOSTED_URL = 'postgres://owner:secret@ep-example-123456.eu-central-1.aws.neon.tech/neondb';

describe('shouldCreateLocalLogins', () => {
  test('creates them for a local database when APP_ENV is local or unset', () => {
    expect(shouldCreateLocalLogins('local', LOCAL_URL)).toBe(true);
    expect(shouldCreateLocalLogins(undefined, LOCAL_URL)).toBe(true);
    expect(shouldCreateLocalLogins('', LOCAL_URL)).toBe(true);
    expect(shouldCreateLocalLogins('local', 'postgres://u:p@127.0.0.1:5432/db')).toBe(true);
    expect(shouldCreateLocalLogins('local', 'postgres://u:p@[::1]:5432/db')).toBe(true);
  });

  test('skips them on a hosted environment, whatever the host', () => {
    for (const env of ['staging', 'production']) {
      expect(shouldCreateLocalLogins(env, HOSTED_URL)).toBe(false);
      expect(shouldCreateLocalLogins(env, LOCAL_URL)).toBe(false);
    }
  });

  test('refuses APP_ENV local (or unset) against a database on another host', () => {
    expect(() => shouldCreateLocalLogins('local', HOSTED_URL)).toThrow(LocalLoginsRefusedError);
    expect(() => shouldCreateLocalLogins(undefined, HOSTED_URL)).toThrow(LocalLoginsRefusedError);
  });

  test('never puts the password in the message', () => {
    expect(() => shouldCreateLocalLogins('local', HOSTED_URL)).not.toThrow(/secret/);
  });

  test('refuses a URL it cannot read', () => {
    expect(() => shouldCreateLocalLogins('local', 'not a url')).toThrow(LocalLoginsRefusedError);
  });
});
