import type { TokenPair } from '@1minitman/contracts';
import { AppError, clientError } from '../errors';
import { createRefresher, SESSION_ENDING_REASONS, type RefresherDeps } from './refresh';

const pair = (n: number): TokenPair => ({
  token_type: 'Bearer',
  access_token: `access-${n}`,
  access_token_expires_at: '2026-12-11T12:15:00.000Z',
  refresh_token: `refresh-${n}`,
  refresh_token_expires_at: '2027-01-10T12:00:00.000Z',
});

const refused = (reason: string, status = 401) =>
  new AppError({
    reason,
    status,
    requestId: null,
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const setUp = (overrides: Partial<RefresherDeps> = {}) => {
  let stored: string | null = 'refresh-0';
  let n = 0;
  const deps = {
    readRefreshToken: jest.fn(async () => stored),
    saveRefreshToken: jest.fn(async (token: string) => {
      stored = token;
    }),
    exchange: jest.fn(async () => pair((n += 1))),
    onAccessToken: jest.fn(),
    onSessionEnded: jest.fn(async () => undefined),
    onSaveFailed: jest.fn(),
    ...overrides,
  };
  const refresher = createRefresher(deps);
  return { deps, refresh: refresher.refresh, remember: refresher.remember, stored: () => stored };
};

describe('createRefresher', () => {
  it('exchanges the stored token, keeps the next one and hands on the access token', async () => {
    const { deps, refresh, stored } = setUp();
    await expect(refresh()).resolves.toEqual({
      token: 'access-1',
      expiresAt: Date.parse('2026-12-11T12:15:00.000Z'),
    });
    expect(deps.exchange).toHaveBeenCalledWith('refresh-0');
    expect(stored()).toBe('refresh-1');
    expect(deps.onAccessToken).toHaveBeenCalledWith(expect.objectContaining({ token: 'access-1' }));
  });

  it('sends one refresh at a time: calls made meanwhile share its answer', async () => {
    let release: (value: TokenPair) => void = () => undefined;
    const exchange = jest
      .fn<Promise<TokenPair>, [string]>()
      .mockImplementationOnce(() => new Promise<TokenPair>((resolve) => (release = resolve)))
      .mockImplementation(async () => pair(2));
    const { deps, refresh } = setUp({ exchange });
    const first = refresh();
    const second = refresh();
    while (exchange.mock.calls.length === 0) await Promise.resolve();
    release(pair(1));
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ token: 'access-1' }),
      expect.objectContaining({ token: 'access-1' }),
    ]);
    expect(deps.exchange).toHaveBeenCalledTimes(1);
    // The next call, after the answer, is a new refresh with the new token.
    await refresh();
    expect(deps.exchange).toHaveBeenLastCalledWith('refresh-1');
  });

  it('returns null with no stored token, and asks nothing', async () => {
    const { deps, refresh } = setUp({ readRefreshToken: jest.fn(async () => null) });
    await expect(refresh()).resolves.toBeNull();
    expect(deps.exchange).not.toHaveBeenCalled();
    expect(deps.onSessionEnded).not.toHaveBeenCalled();
  });

  it.each([...SESSION_ENDING_REASONS])('ends the session on %s', async (reason) => {
    const { deps, refresh } = setUp({
      exchange: jest.fn(async () => Promise.reject(refused(reason))),
    });
    await expect(refresh()).resolves.toBeNull();
    expect(deps.onSessionEnded).toHaveBeenCalledWith(reason);
    expect(deps.onAccessToken).not.toHaveBeenCalled();
  });

  it('keeps the session when there is no answer or the API fails', async () => {
    for (const error of [clientError('no_connection'), refused('internal', 500)]) {
      const { deps, refresh, stored } = setUp({
        exchange: jest.fn(async () => Promise.reject(error)),
      });
      await expect(refresh()).rejects.toBe(error);
      expect(deps.onSessionEnded).not.toHaveBeenCalled();
      expect(stored()).toBe('refresh-0');
    }
  });

  it('goes on in memory when the next refresh token cannot be saved', async () => {
    const failure = new Error('keychain locked');
    const { deps, refresh } = setUp({
      saveRefreshToken: jest.fn(async () => Promise.reject(failure)),
    });
    await expect(refresh()).resolves.toMatchObject({ token: 'access-1' });
    expect(deps.onSaveFailed).toHaveBeenCalledWith(failure);
    // Storage still holds the used token; the next refresh must not send it (`token_reuse`).
    await expect(refresh()).resolves.toMatchObject({ token: 'access-2' });
    expect(deps.exchange).toHaveBeenLastCalledWith('refresh-1');
  });

  it('uses a token remembered from outside, and storage again once it is forgotten', async () => {
    const { deps, refresh, remember } = setUp();
    remember('refresh-signed-in');
    await refresh();
    expect(deps.exchange).toHaveBeenLastCalledWith('refresh-signed-in');
    remember(null);
    await refresh();
    // Storage now holds refresh-1, saved by the first refresh.
    expect(deps.exchange).toHaveBeenLastCalledWith('refresh-1');
  });

  it('forgets the token in memory when the server ends the session', async () => {
    const exchange = jest
      .fn<Promise<TokenPair>, [string]>()
      .mockResolvedValueOnce(pair(1))
      .mockRejectedValueOnce(refused('token_reuse'))
      .mockResolvedValueOnce(pair(3));
    const { refresh } = setUp({
      exchange,
      saveRefreshToken: jest.fn(async () => Promise.reject(new Error('locked'))),
    });
    await refresh();
    await expect(refresh()).resolves.toBeNull();
    await refresh();
    expect(exchange.mock.calls.map(([token]) => token)).toEqual([
      'refresh-0',
      'refresh-1',
      'refresh-0',
    ]);
  });

  it('tries again after a failed refresh', async () => {
    const exchange = jest
      .fn()
      .mockRejectedValueOnce(clientError('timeout'))
      .mockResolvedValueOnce(pair(1));
    const { refresh } = setUp({ exchange });
    await expect(refresh()).rejects.toMatchObject({ reason: 'timeout' });
    await expect(refresh()).resolves.toMatchObject({ token: 'access-1' });
  });
});
