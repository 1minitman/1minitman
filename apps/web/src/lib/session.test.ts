import { describe, expect, test, vi } from 'vitest';
import {
  createSession,
  type ChannelLike,
  type LockManagerLike,
  type RefreshOutcome,
} from './session';

/**
 * A stand-in for the API's refresh rotation, shared by every "tab" like the browser's cookie jar
 * is: each refresh presents the cookie as it is when the request leaves, and the API rotates it
 * when the answer comes back. A token presented twice ends the family (`token_reuse`).
 */
const rotatingApi = (latencyMs = 5) => {
  let cookie = 'r0';
  let issued = 0;
  const presented: string[] = [];
  let familyEnded = false;
  const refresh = async (): Promise<RefreshOutcome> => {
    const sent = cookie;
    presented.push(sent);
    await new Promise((resolve) => setTimeout(resolve, latencyMs));
    if (familyEnded || presented.filter((token) => token === sent).length > 1) {
      familyEnded = true;
      return { ok: false, reason: 'token_reuse' };
    }
    issued += 1;
    cookie = `r${issued}`;
    return { ok: true, accessToken: `a${issued}` };
  };
  return { refresh, presented, ended: () => familyEnded };
};

/** `navigator.locks` for several tabs: one holder at a time per name. */
const sharedLocks = (): LockManagerLike => {
  const tails = new Map<string, Promise<unknown>>();
  return {
    request: <T>(name: string, callback: () => Promise<T>) => {
      const previous = tails.get(name) ?? Promise.resolve();
      const run = previous.then(callback, callback);
      tails.set(
        name,
        run.catch(() => undefined),
      );
      return run;
    },
  };
};

/** BroadcastChannel for several tabs: a message reaches every other tab, a task later. */
const channelHub = () => {
  const members: ((data: unknown) => void)[] = [];
  return () => {
    let own: ((data: unknown) => void) | undefined;
    const channel: ChannelLike = {
      postMessage: (data) => {
        for (const member of members)
          if (member !== own) setTimeout(() => member(structuredClone(data)), 0);
      },
      addEventListener: (_type, listener) => {
        own = (data) => listener({ data });
        members.push(own);
      },
    };
    return channel;
  };
};

const ok = (status = 200) => new Response('{}', { status });
const request = (path: string, init?: RequestInit) =>
  new Request(`https://api.test${path}`, { method: 'GET', ...init });

describe('refresh across tabs (rule 28, coordinator Q9)', () => {
  test('without any coordination two tabs reuse a token: the stand-in API sees it', async () => {
    const api = rotatingApi();
    const tabs = [createSession({ refresh: api.refresh }), createSession({ refresh: api.refresh })];
    await Promise.all(tabs.map((tab) => tab.refresh()));
    expect(api.ended()).toBe(true);
  });

  test('navigator.locks: five tabs refreshing at once never present the same token', async () => {
    const api = rotatingApi();
    const locks = sharedLocks();
    const tabs = Array.from({ length: 5 }, () => createSession({ refresh: api.refresh, locks }));
    const outcomes = await Promise.all(tabs.map((tab) => tab.refresh()));
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(new Set(api.presented).size).toBe(api.presented.length);
    expect(api.ended()).toBe(false);
    expect(tabs.every((tab) => tab.hasAccessToken())).toBe(true);
  });

  test('BroadcastChannel where locks are missing: three tabs never present the same token', async () => {
    const api = rotatingApi();
    const join = channelHub();
    let id = 0;
    const tabs = Array.from({ length: 3 }, () =>
      createSession({
        refresh: api.refresh,
        channel: join(),
        claimWindowMs: 10,
        randomId: () => `tab-${(id += 1)}`,
      }),
    );
    const outcomes = await Promise.all(tabs.map((tab) => tab.refresh()));
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(new Set(api.presented).size).toBe(3);
    expect(api.ended()).toBe(false);
  });

  test('BroadcastChannel: a tab whose peer never says done goes ahead after the timeout', async () => {
    const api = rotatingApi(0);
    const join = channelHub();
    const silent = join();
    const tab = createSession({
      refresh: api.refresh,
      channel: join(),
      claimWindowMs: 5,
      claimTimeoutMs: 30,
      randomId: () => 'z',
    });
    silent.postMessage({ kind: 'claim', id: 'a', at: 0 });
    silent.postMessage({ kind: 'not-a-message' });
    silent.postMessage(null);
    const started = Date.now();
    expect(await tab.refresh()).toEqual({ ok: true, accessToken: 'a1' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  test('in one tab, callers that arrive during a refresh share it', async () => {
    const refresh = vi.fn(async (): Promise<RefreshOutcome> => ({ ok: true, accessToken: 't' }));
    const tab = createSession({ refresh });
    await Promise.all([tab.refresh(), tab.refresh(), tab.refresh()]);
    expect(refresh).toHaveBeenCalledTimes(1);
    await tab.refresh();
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('sign-out', () => {
  test('a refused refresh signs the tab out with the API reason', async () => {
    const tab = createSession({ refresh: async () => ({ ok: false, reason: 'session_expired' }) });
    tab.signedIn('t');
    const reasons: string[] = [];
    tab.onSignedOut((reason) => reasons.push(reason));
    expect(await tab.refresh()).toEqual({ ok: false, reason: 'session_expired' });
    expect(tab.hasAccessToken()).toBe(false);
    expect(reasons).toEqual(['session_expired']);
  });

  test('a refresh that cannot reach the API keeps the session and reports network', async () => {
    const tab = createSession({
      refresh: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    tab.signedIn('t');
    const listener = vi.fn();
    tab.onSignedOut(listener);
    expect(await tab.refresh()).toEqual({ ok: false, reason: 'network' });
    expect(tab.hasAccessToken()).toBe(true);
    expect(listener).not.toHaveBeenCalled();
  });

  test('signing out in one tab signs the others out; an unsubscribed listener hears nothing', async () => {
    const join = channelHub();
    const [one, two] = [
      createSession({ refresh: async () => ({ ok: true, accessToken: 'x' }), channel: join() }),
      createSession({ refresh: async () => ({ ok: true, accessToken: 'y' }), channel: join() }),
    ];
    one.signedIn('x');
    two.signedIn('y');
    const heard = vi.fn();
    const gone = vi.fn();
    two.onSignedOut(heard);
    one.onSignedOut(gone)();
    one.signOut();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(one.hasAccessToken()).toBe(false);
    expect(two.hasAccessToken()).toBe(false);
    expect(heard).toHaveBeenCalledWith('signed_out');
    expect(gone).not.toHaveBeenCalled();
  });
});

describe('requests', () => {
  const signedInTab = (outcome: RefreshOutcome = { ok: true, accessToken: 'fresh' }) => {
    const tab = createSession({ refresh: async () => outcome });
    tab.signedIn('stale');
    return tab;
  };

  test('a member request carries the access token', async () => {
    const base = vi.fn(async (_: Request) => ok());
    await signedInTab().wrapFetch(base)(request('/v1/me'));
    expect(base.mock.calls[0]![0].headers.get('authorization')).toBe('Bearer stale');
  });

  test('no token yet: the request goes without one', async () => {
    const base = vi.fn(async (_: Request) => ok());
    await createSession({ refresh: async () => ({ ok: false, reason: 'x' }) }).wrapFetch(base)(
      request('/v1/me'),
    );
    expect(base.mock.calls[0]![0].headers.has('authorization')).toBe(false);
  });

  test('a 401 is refreshed once and the request, body included, sent once more', async () => {
    const seen: [string | null, string][] = [];
    const base = vi.fn(async (sent: Request) => {
      seen.push([sent.headers.get('authorization'), await sent.text()]);
      return ok(seen.length === 1 ? 401 : 200);
    });
    const response = await signedInTab().wrapFetch(base)(
      request('/v1/me/settings', { method: 'PATCH', body: '{"a":1}' }),
    );
    expect(response.status).toBe(200);
    expect(seen).toEqual([
      ['Bearer stale', '{"a":1}'],
      ['Bearer fresh', '{"a":1}'],
    ]);
  });

  test('a 401 whose refresh is refused returns the first answer and sends nothing more', async () => {
    const base = vi.fn(async (_: Request) => ok(401));
    const response = await signedInTab({ ok: false, reason: 'token_reuse' }).wrapFetch(base)(
      request('/v1/me'),
    );
    expect(response.status).toBe(401);
    expect(base).toHaveBeenCalledTimes(1);
  });

  test('an answer other than 401 is returned as it is', async () => {
    const base = vi.fn(async (_: Request) => ok(403));
    expect((await signedInTab().wrapFetch(base)(request('/v1/me'))).status).toBe(403);
    expect(base).toHaveBeenCalledTimes(1);
  });

  test.each([
    '/v1/auth/password/login',
    '/v1/auth/refresh',
    '/v1/auth/device/start',
    '/v1/auth/device/verify',
  ])('%s: no access token, and a 401 is not refreshed', async (path) => {
    const base = vi.fn(async (_: Request) => ok(401));
    await signedInTab().wrapFetch(base)(request(path, { method: 'POST', body: '{}' }));
    expect(base).toHaveBeenCalledTimes(1);
    expect(base.mock.calls[0]![0].headers.has('authorization')).toBe(false);
  });

  test.each(['/v1/auth/logout', '/v1/auth/logout-others'])(
    '%s with an expired access token is refreshed and sent once more',
    async (path) => {
      const seen: (string | null)[] = [];
      const base = vi.fn(async (sent: Request) => {
        seen.push(sent.headers.get('authorization'));
        return ok(seen.length === 1 ? 401 : 200);
      });
      const response = await signedInTab().wrapFetch(base)(request(path, { method: 'POST' }));
      expect(response.status).toBe(200);
      expect(seen).toEqual(['Bearer stale', 'Bearer fresh']);
    },
  );
});
