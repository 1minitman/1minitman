import { handoffToken, takeDevSession, type HandoffDeps } from './session-handoff';

jest.mock('@/lib/auth/session', () => ({
  session: { restore: jest.fn(), signOut: jest.fn() },
}));
jest.mock('@/lib/storage/secure', () => ({
  SECURE_KEYS: { refreshToken: 'auth.refresh_token' },
  secureStore: { set: jest.fn() },
}));

// The dev session hand-off (P-0667). Synthetic tokens: 43 base64url characters, nothing real.
const TOKEN = 'A'.repeat(20) + '_-' + 'b'.repeat(21);

const fakeDeps = () => {
  const calls: string[] = [];
  const deps: HandoffDeps = {
    restore: jest.fn(async () => {
      calls.push('restore');
    }),
    signOut: jest.fn(async () => {
      calls.push('signOut');
    }),
    saveRefreshToken: jest.fn(async (token: string) => {
      calls.push(`save:${token}`);
    }),
  };
  return { deps, calls };
};

describe('dev session hand-off (P-0667)', () => {
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    // The token is never written to the console, whatever happened.
    for (const spy of [log, warn, error]) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
      spy.mockRestore();
    }
  });

  test('other links are not its business', async () => {
    const { deps, calls } = fakeDeps();
    for (const path of [
      '/specs',
      'oneminitman://match/123',
      '/profile/edit?rt=' + TOKEN,
      'oneminitman://dev-sessions?rt=' + TOKEN,
    ]) {
      expect(await takeDevSession(path, deps)).toBeNull();
    }
    expect(calls).toEqual([]);
  });

  test('a hand-off link ends the old session, keeps the token, restores, then goes to the entry', async () => {
    for (const path of [
      `oneminitman://dev-session?rt=${TOKEN}`,
      `/dev-session?rt=${TOKEN}`,
      `dev-session?rt=${TOKEN}`,
    ]) {
      const { deps, calls } = fakeDeps();
      expect(await takeDevSession(path, deps)).toBe('/');
      expect(calls).toEqual(['restore', 'signOut', `save:${TOKEN}`, 'restore']);
    }
  });

  test('a start-up restore that fails does not stop the hand-off', async () => {
    const { deps, calls } = fakeDeps();
    (deps.restore as jest.Mock).mockRejectedValueOnce(new Error('offline'));
    expect(await takeDevSession(`oneminitman://dev-session?rt=${TOKEN}`, deps)).toBe('/');
    expect(calls).toEqual(['signOut', `save:${TOKEN}`, 'restore']);
  });

  test('a link without a well-formed token changes nothing and routes no token', async () => {
    const { deps, calls } = fakeDeps();
    for (const path of [
      'oneminitman://dev-session',
      'oneminitman://dev-session?rt=',
      `oneminitman://dev-session?rt=${TOKEN}x`,
      `oneminitman://dev-session?rt=${TOKEN.slice(1)}`,
      `oneminitman://dev-session?rt=${TOKEN.replace('A', '+')}`,
      `oneminitman://dev-session?token=${TOKEN}`,
    ]) {
      expect(await takeDevSession(path, deps)).toBe('/');
    }
    expect(calls).toEqual([]);
  });

  test('reads the token from the query only', () => {
    expect(handoffToken(`oneminitman://dev-session?rt=${TOKEN}`)).toBe(TOKEN);
    expect(handoffToken(`oneminitman://dev-session?x=1&rt=${TOKEN}`)).toBe(TOKEN);
    expect(handoffToken('oneminitman://dev-session')).toBeNull();
  });
});
