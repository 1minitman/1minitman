import type { TokenPair } from '@1minitman/contracts';
import type { SessionMember } from '@/stores/session';
import { AppError } from '../errors';
import { createSessionClient, type SessionDeps } from './session';

// The app's own instance loads the outbox, which reports through Sentry; Jest cannot load either.
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'this-device-only',
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

const MEMBER: SessionMember = {
  id: '0190a000-0000-7000-8000-000000000216',
  status: 'active',
  onboarding_step: 10,
  onboarding_completed_at: '2026-12-01T00:00:00.000Z',
  locale: 'en',
};

const pair = (n: number): TokenPair => ({
  token_type: 'Bearer',
  access_token: `access-${n}`,
  access_token_expires_at: '2026-12-11T12:15:00.000Z',
  refresh_token: `refresh-${n}`,
  refresh_token_expires_at: '2027-01-10T12:00:00.000Z',
});

const refused = (reason: string) =>
  new AppError({
    reason,
    status: 401,
    requestId: null,
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const setUp = (overrides: Partial<SessionDeps> = {}, stored: string | null = 'refresh-0') => {
  const calls: string[] = [];
  const state = {
    member: null as SessionMember | null,
    accessToken: null as string | null,
    expiresAt: null as number | null,
  };
  let n = 0;
  let refreshToken = stored;
  const deps: SessionDeps = {
    readRefreshToken: jest.fn(async () => refreshToken),
    saveRefreshToken: jest.fn(async (token: string) => {
      calls.push('save');
      refreshToken = token;
    }),
    exchange: jest.fn(async () => pair((n += 1))),
    fetchMe: jest.fn(async (token: string) => {
      calls.push(`me:${token}`);
      return MEMBER;
    }),
    logout: jest.fn(async () => undefined),
    setOutboxMember: jest.fn((id: string) => calls.push(`outbox:${id}`)),
    setLocale: jest.fn((locale: string) => calls.push(`locale:${locale}`)),
    // The access token restored below is live (it expires at 12:15).
    now: () => Date.parse('2026-12-11T12:00:00.000Z'),
    store: () => ({
      member: state.member,
      accessToken: state.accessToken,
      accessTokenExpiresAt: state.expiresAt,
      setMember: (member) => {
        calls.push('member');
        state.member = member;
      },
      setAccessToken: (token, expiresAt = null) => {
        calls.push(`token:${token}`);
        state.accessToken = token;
        state.expiresAt = expiresAt;
      },
    }),
    ...overrides,
  };
  const client = createSessionClient(deps);
  const ended = jest.fn(async () => undefined);
  client.onSessionEnded(ended);
  return { client, deps, calls, state, ended, refreshToken: () => refreshToken };
};

describe('createSessionClient', () => {
  it('restores a stored session: the member is known before the token is set', async () => {
    const { client, calls, state } = setUp();
    await expect(client.restore()).resolves.toEqual(MEMBER);
    expect(calls).toEqual([
      'save',
      'me:access-1',
      `outbox:${MEMBER.id}`,
      'locale:en',
      'member',
      'token:access-1',
    ]);
    expect(state.expiresAt).toBe(Date.parse('2026-12-11T12:15:00.000Z'));
  });

  it('re-reads the member after a mid-session standing refusal, once for refusals together (P-1012, X4)', async () => {
    const { client, deps, state } = setUp();
    await client.restore();
    const suspended: SessionMember = { ...MEMBER, status: 'suspended' };
    (deps.fetchMe as jest.Mock).mockClear().mockResolvedValue(suspended);
    await Promise.all([client.rereadMember(), client.rereadMember()]);
    expect(deps.fetchMe).toHaveBeenCalledTimes(1);
    expect(state.member).toEqual(suspended);
  });

  it('keeps the member when the read answers for someone else (a session changed meanwhile; P-1012)', async () => {
    const { client, deps, state } = setUp();
    await client.restore();
    (deps.fetchMe as jest.Mock).mockResolvedValue({
      ...MEMBER,
      id: '0190a000-0000-7000-8000-000000000217',
      status: 'suspended',
    });
    await client.rereadMember();
    expect(state.member).toEqual(MEMBER);
  });

  it('re-reads nothing without a session, and keeps the member when the read fails (P-1012)', async () => {
    const signedOut = setUp();
    await signedOut.client.rereadMember();
    expect(signedOut.deps.fetchMe).not.toHaveBeenCalled();
    const { client, deps, state } = setUp();
    await client.restore();
    (deps.fetchMe as jest.Mock).mockRejectedValue(refused('internal'));
    await client.rereadMember();
    expect(state.member).toEqual(MEMBER);
  });

  it('restores nothing on a device with no stored token', async () => {
    const { client, deps } = setUp({}, null);
    await expect(client.restore()).resolves.toBeNull();
    expect(deps.fetchMe).not.toHaveBeenCalled();
  });

  it('ends a session the server refuses, on reuse as on expiry', async () => {
    for (const reason of ['token_reuse', 'session_expired']) {
      const { client, ended, deps } = setUp({
        exchange: jest.fn(async () => Promise.reject(refused(reason))),
      });
      await expect(client.restore()).resolves.toBeNull();
      expect(ended).toHaveBeenCalledWith(reason);
      expect(deps.fetchMe).not.toHaveBeenCalled();
    }
  });

  // P-0715: a suspension or ban revokes the member's sessions. The refresh is refused like any
  // ended session, so the device signs out and A0 leads to sign-in, never to the start-up error;
  // signing in again opens the limited session that reaches H6 (TRX-005).
  it('a session a ban revoked ends quietly, whatever the refusal says', async () => {
    for (const reason of ['unauthenticated', 'session_expired']) {
      const { client, ended } = setUp({
        exchange: jest.fn(async () => Promise.reject(refused(reason))),
      });
      await expect(client.restore()).resolves.toBeNull();
      expect(ended).toHaveBeenCalledWith(reason);
    }
  });

  it('keeps a language this build does not have out of the preferences', async () => {
    const { client, deps } = setUp({
      fetchMe: jest.fn(async () => ({ ...MEMBER, locale: 'xx' as SessionMember['locale'] })),
    });
    await client.restore();
    expect(deps.setLocale).not.toHaveBeenCalled();
  });

  it('renews the token of a signed-in member for the API client', async () => {
    const { client, state } = setUp();
    await client.restore();
    await expect(client.refreshAccessToken()).resolves.toBe('access-2');
    expect(state.accessToken).toBe('access-2');
  });

  it('answers null to the API client once the session has ended', async () => {
    const { client, ended } = setUp({
      exchange: jest.fn(async () => Promise.reject(refused('token_reuse'))),
    });
    await expect(client.refreshAccessToken()).resolves.toBeNull();
    expect(ended).toHaveBeenCalledWith('token_reuse');
  });

  it('begins a session from a sign-in answer, saving the refresh token first', async () => {
    const { client, calls, refreshToken } = setUp({}, null);
    await expect(client.begin(pair(7))).resolves.toEqual(MEMBER);
    expect(calls[0]).toBe('save');
    expect(calls.at(-1)).toBe('token:access-7');
    expect(refreshToken()).toBe('refresh-7');
  });

  const failFirstSave = () =>
    jest
      .fn<Promise<void>, [string]>()
      .mockRejectedValueOnce(new Error('locked'))
      .mockResolvedValue(undefined);

  it("renews a new sign-in with its own token, never an earlier session's", async () => {
    const { client, deps } = setUp({ saveRefreshToken: failFirstSave() });
    await client.restore(); // saving refresh-1 fails: it is kept in memory only
    await client.begin(pair(7));
    await client.refreshAccessToken();
    expect(deps.exchange).toHaveBeenLastCalledWith('refresh-7');
  });

  it('forgets the token in memory at sign-out', async () => {
    const { client, deps } = setUp({ saveRefreshToken: failFirstSave() });
    await client.restore();
    await client.signOut();
    await client.refreshAccessToken();
    // Only storage is left (in the app, sign-out has emptied it too).
    expect(deps.exchange).toHaveBeenLastCalledWith('refresh-0');
  });

  it('does not begin a session whose refresh token cannot be kept', async () => {
    const failure = new Error('keychain locked');
    const { client, deps, state } = setUp({
      saveRefreshToken: jest.fn(async () => Promise.reject(failure)),
    });
    await expect(client.begin(pair(7))).rejects.toBe(failure);
    expect(deps.fetchMe).not.toHaveBeenCalled();
    expect(state.accessToken).toBeNull();
  });

  it('signs out on the server, then clears the device, whatever the server answered', async () => {
    const { client, deps, ended } = setUp({
      logout: jest.fn(async () => Promise.reject(refused('x'))),
    });
    await client.restore();
    await client.signOut();
    expect(deps.logout).toHaveBeenCalledWith('access-1');
    expect(ended).toHaveBeenCalledWith('signed_out');
  });

  it('P-1046: a live token removes this device’s push token, then logs out, in that order', async () => {
    const order: string[] = [];
    const { client, deps } = setUp({
      forgetPushToken: jest.fn(async (token: string) => void order.push(`forget:${token}`)),
      logout: jest.fn(async (token: string) => void order.push(`logout:${token}`)),
    });
    await client.restore();
    (deps.exchange as jest.Mock).mockClear();
    await client.signOut();
    expect(order).toEqual(['forget:access-1', 'logout:access-1']);
    expect(deps.exchange).not.toHaveBeenCalled();
  });

  it('P-1046: an access token that ran out while the app sat idle is renewed first, so the server session really ends', async () => {
    const order: string[] = [];
    const { client } = setUp({
      now: () => Date.parse('2026-12-11T13:00:00.000Z'),
      forgetPushToken: jest.fn(async (token: string) => void order.push(`forget:${token}`)),
      logout: jest.fn(async (token: string) => void order.push(`logout:${token}`)),
    });
    await client.restore();
    await client.signOut();
    expect(order).toEqual(['forget:access-2', 'logout:access-2']);
  });

  it('P-1184: the last outbox send runs after the renewal and before the session is revoked', async () => {
    const order: string[] = [];
    let read: () => string | null = () => null;
    const { client, state } = setUp({
      now: () => Date.parse('2026-12-11T13:00:00.000Z'),
      flushBeforeSignOut: jest.fn(async () => void order.push(`flush:${read()}`)),
      forgetPushToken: jest.fn(async (token: string) => void order.push(`forget:${token}`)),
      logout: jest.fn(async (token: string) => void order.push(`logout:${token}`)),
    });
    read = () => state.accessToken;
    await client.restore();
    await client.signOut();
    // The flush is signed with the renewed token, and nothing is sent once the session is gone.
    expect(order).toEqual(['flush:access-2', 'forget:access-2', 'logout:access-2']);
  });

  it('P-1184: a failed last send never stops the sign-out', async () => {
    const { client, deps, ended } = setUp({
      flushBeforeSignOut: jest.fn(async () => Promise.reject(new Error('flush failed'))),
    });
    await client.restore();
    await client.signOut();
    expect(deps.logout).toHaveBeenCalledWith('access-1');
    expect(ended).toHaveBeenCalledWith('signed_out');
  });

  it('P-1046: a token about to run out (within 30 seconds) is renewed too', async () => {
    const order: string[] = [];
    const { client } = setUp({
      now: () => Date.parse('2026-12-11T12:14:45.000Z'),
      forgetPushToken: jest.fn(async (token: string) => void order.push(`forget:${token}`)),
      logout: jest.fn(async (token: string) => void order.push(`logout:${token}`)),
    });
    await client.restore();
    await client.signOut();
    expect(order).toEqual(['forget:access-2', 'logout:access-2']);
  });

  it('P-1046: best effort: a failed removal never skips the logout; a failed renewal or logout still clears the device', async () => {
    const { client, deps, ended } = setUp({
      forgetPushToken: jest.fn(async () => Promise.reject(refused('no_connection'))),
      logout: jest.fn(async () => Promise.reject(refused('no_connection'))),
    });
    await client.restore();
    await client.signOut();
    expect(deps.forgetPushToken).toHaveBeenCalledWith('access-1');
    expect(deps.logout).toHaveBeenCalledWith('access-1');
    expect(ended).toHaveBeenCalledWith('signed_out');

    const offline = setUp({
      now: () => Date.parse('2026-12-11T13:00:00.000Z'),
      forgetPushToken: jest.fn(async () => undefined),
    });
    await offline.client.restore();
    (offline.deps.exchange as jest.Mock).mockRejectedValueOnce(refused('no_connection'));
    await offline.client.signOut();
    // The renewal failed: the old token is still tried, and the device is cleared.
    expect(offline.deps.logout).toHaveBeenCalledWith('access-1');
    expect(offline.ended).toHaveBeenCalledWith('signed_out');
  });

  it('clears the device without a server call when no token is held', async () => {
    const { client, deps, ended } = setUp({}, null);
    await client.signOut();
    expect(deps.logout).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledWith('signed_out');
  });
});
