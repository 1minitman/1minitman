// The app's native intent (P-0667): links pass unchanged, and only a development build made with
// APP_ENV=local loads the dev session hand-off. Whether a release bundle contains the hand-off
// at all is checked on a real bundle by scripts/check-release-bundle.mjs.

const mockTakeDevSession = jest.fn();
let mockAppEnv = 'local';

jest.mock('@/lib/app-info', () => ({
  get appInfo() {
    return { env: mockAppEnv };
  },
}));
jest.mock('@/dev/session-handoff', () => ({
  takeDevSession: (...args: unknown[]) => mockTakeDevSession(...args),
}));

import { redirectSystemPath } from '@/app/+native-intent';

const TOKEN = 'c'.repeat(43);

describe('native intent (P-0667)', () => {
  beforeEach(() => {
    mockTakeDevSession.mockReset();
    mockAppEnv = 'local';
  });

  test('a local development build hands dev-session links over and keeps other links', async () => {
    mockTakeDevSession.mockResolvedValueOnce('/');
    expect(
      await redirectSystemPath({ path: `oneminitman://dev-session?rt=${TOKEN}`, initial: true }),
    ).toBe('/');
    mockTakeDevSession.mockResolvedValueOnce(null);
    expect(await redirectSystemPath({ path: '/specs', initial: false })).toBe('/specs');
  });

  test('a hand-off that throws goes to the entry, never on with the token', async () => {
    mockTakeDevSession.mockRejectedValueOnce(new Error('keychain'));
    expect(
      await redirectSystemPath({ path: `oneminitman://dev-session?rt=${TOKEN}`, initial: false }),
    ).toBe('/');
  });

  test.each(['dev', 'demo', 'staging', 'production', 'unknown'])(
    'an %s build never calls the hand-off',
    async (env) => {
      mockAppEnv = env;
      const path = `oneminitman://dev-session?rt=${TOKEN}`;
      expect(await redirectSystemPath({ path, initial: true })).toBe(path);
      expect(mockTakeDevSession).not.toHaveBeenCalled();
    },
  );
});
