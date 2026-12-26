import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';
import {
  api,
  createApiFetch,
  healthQuery,
  parseResponse,
  REFRESH_AHEAD_MS,
  setAccessTokenRefresh,
} from './api';
import { z } from 'zod';

const problem = {
  type: 'tag:1minitman.com,2026:problem:not_found',
  title: 'Not found',
  status: 404,
  instance: '/v1/thing',
  request_id: 'req_12345678',
  reason: 'not_found',
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const setUp = (
  respond: (request: Request) => Promise<Response>,
  overrides: { token?: string | null; platform?: string; timeoutMs?: number } = {},
) => {
  const fetch = jest.fn(respond);
  const apiFetch = createApiFetch({
    fetch: fetch as unknown as typeof globalThis.fetch,
    timeoutMs: overrides.timeoutMs ?? 1_000,
    platform: 'platform' in overrides ? overrides.platform : 'ios',
    version: '1.2.3',
    accessToken: () => overrides.token ?? null,
  });
  const sent = () => {
    const request = fetch.mock.calls[0]?.[0];
    if (!request) throw new Error('No request was sent.');
    return request;
  };
  return { apiFetch, fetch, sent };
};

const request = (init?: RequestInit) => new Request('http://localhost:4000/health', init);

describe('createApiFetch', () => {
  it('says which build is calling and returns a successful response untouched', async () => {
    const { apiFetch, sent } = setUp(async () => json(200, { status: 'ok' }));

    const response = await apiFetch(request());

    expect(response.status).toBe(200);
    expect(sent().headers.get('X-Client-Platform')).toBe('ios');
    expect(sent().headers.get('X-Client-Version')).toBe('1.2.3');
    expect(sent().headers.get('Authorization')).toBeNull();
  });

  it("sends the member's app language, which the API's message rules read (P-1085, M-15)", async () => {
    usePreferencesStore.getState().setLocale('pcm');
    const { apiFetch, sent } = setUp(async () => json(200, {}));
    await apiFetch(request());
    expect(sent().headers.get('Accept-Language')).toBe('pcm');
    usePreferencesStore.getState().setLocale('en');
  });

  it('signs the request when a member is signed in', async () => {
    const { apiFetch, sent } = setUp(async () => json(200, {}), { token: 'access-token' });
    await apiFetch(request());
    expect(sent().headers.get('Authorization')).toBe('Bearer access-token');
  });

  it('sends no platform when it is not one the API knows', async () => {
    const { apiFetch, sent } = setUp(async () => json(200, {}), { platform: undefined });
    await apiFetch(request());
    expect(sent().headers.has('X-Client-Platform')).toBe(false);
  });

  it('keeps the headers and body the caller set', async () => {
    const { apiFetch, sent } = setUp(async () => json(200, {}));
    await apiFetch(
      request({ method: 'POST', body: '{"a":1}', headers: { 'Idempotency-Key': 'key-1' } }),
    );
    expect(sent().method).toBe('POST');
    expect(sent().headers.get('Idempotency-Key')).toBe('key-1');
    await expect(sent().text()).resolves.toBe('{"a":1}');
  });

  it('throws the problem the API returned', async () => {
    const { apiFetch } = setUp(async () => json(404, problem));
    await expect(apiFetch(request())).rejects.toMatchObject({
      name: 'AppError',
      reason: 'not_found',
      status: 404,
      requestId: 'req_12345678',
      retry: 'never',
    });
  });

  it('tells the session of a standing refusal and still throws it; not of any other (P-1012, X4)', async () => {
    const told: string[] = [];
    for (const [status, reason] of [
      [403, 'suspended'],
      [409, 'deletion_state'],
      [403, 'forbidden'],
      [404, 'not_found'],
    ] as const) {
      const apiFetch = createApiFetch({
        fetch: (async () =>
          json(status, { ...problem, status, reason })) as typeof globalThis.fetch,
        timeoutMs: 1_000,
        platform: 'ios',
        version: '1.2.3',
        accessToken: () => 'access',
        onStandingRefusal: (error) => told.push(error.reason),
      });
      await expect(apiFetch(request())).rejects.toMatchObject({ reason });
    }
    expect(told).toEqual(['suspended', 'deletion_state']);
  });

  it('throws bad_response for an error that is not a problem document', async () => {
    const { apiFetch } = setUp(
      async () =>
        new Response('<html>502</html>', {
          status: 502,
          headers: { 'X-Request-Id': 'req_edge0001' },
        }),
    );
    await expect(apiFetch(request())).rejects.toMatchObject({
      reason: 'bad_response',
      status: 502,
      requestId: 'req_edge0001',
    });
  });

  it('throws no_connection when the request never reached the API', async () => {
    const { apiFetch } = setUp(async () => {
      throw new TypeError('Network request failed');
    });
    await expect(apiFetch(request())).rejects.toMatchObject({
      reason: 'no_connection',
      status: null,
      retry: 'backoff',
    });
  });

  it('gives up after the timeout and throws timeout', async () => {
    const { apiFetch } = setUp(
      (sent) =>
        new Promise<Response>((_resolve, reject) => {
          sent.signal.addEventListener('abort', () => reject(new Error('Aborted')));
        }),
      { timeoutMs: 20 },
    );
    await expect(apiFetch(request())).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('times out when the headers arrive but the body stalls', async () => {
    const { apiFetch } = setUp(
      async (sent) => {
        const stalled = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"status":'));
            sent.signal.addEventListener('abort', () => controller.error(new Error('Aborted')));
          },
        });
        return new Response(stalled, { status: 200 });
      },
      { timeoutMs: 20 },
    );
    await expect(apiFetch(request())).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('returns the whole body, and no body for an empty answer', async () => {
    const withBody = setUp(async () =>
      json(200, { status: 'ok' }, { 'X-Request-Id': 'req_12345678' }),
    );
    const response = await withBody.apiFetch(request());
    await expect(response.json()).resolves.toEqual({ status: 'ok' });
    expect(response.headers.get('X-Request-Id')).toBe('req_12345678');

    const empty = setUp(async () => new Response(null, { status: 204 }));
    const none = await empty.apiFetch(request());
    expect(none.status).toBe(204);
    await expect(none.text()).resolves.toBe('');
  });

  it('passes on a cancellation by the caller instead of calling it a failure', async () => {
    const caller = new AbortController();
    const cancelled = new Error('Aborted');
    const { apiFetch } = setUp(
      (sent) =>
        new Promise<Response>((_resolve, reject) => {
          sent.signal.addEventListener('abort', () => reject(cancelled));
        }),
    );
    const pending = apiFetch(request({ signal: caller.signal }));
    caller.abort();
    await expect(pending).rejects.toBe(cancelled);
  });

  it('does not let a call that was cancelled before it started complete', async () => {
    const caller = new AbortController();
    caller.abort();
    const cancelled = new Error('Aborted');
    const { apiFetch, sent } = setUp((outgoing) =>
      outgoing.signal.aborted ? Promise.reject(cancelled) : Promise.resolve(json(200, {})),
    );

    await expect(apiFetch(request({ signal: caller.signal }))).rejects.toBe(cancelled);
    expect(sent().signal.aborted).toBe(true);
  });
});

describe('parseResponse', () => {
  const Schema = z.object({ status: z.literal('ok') });

  it('returns a body that matches the contract', () => {
    expect(parseResponse(Schema, { status: 'ok' })).toEqual({ status: 'ok' });
  });

  it('throws bad_response for a body that does not', () => {
    expect(() => parseResponse(Schema, { status: 'maybe' })).toThrow(
      expect.objectContaining({ reason: 'bad_response' }),
    );
  });
});

describe("the app's client", () => {
  const realFetch = globalThis.fetch;
  const signal = new AbortController().signal;
  type QueryFn = (context: { signal: AbortSignal }) => Promise<unknown>;
  const health = () => (healthQuery.queryFn as unknown as QueryFn)({ signal });

  afterEach(() => {
    globalThis.fetch = realFetch;
    useSessionStore.setState({ accessToken: null });
  });

  it('asks the configured API for /health, as this build and as the signed-in member', async () => {
    const fetch = jest.fn(async (_request: Request) => json(200, { status: 'ok' }));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    useSessionStore.setState({ accessToken: 'access-1' });

    await expect(health()).resolves.toEqual({ status: 'ok' });

    const sent = fetch.mock.calls[0]?.[0];
    expect(new URL(sent?.url ?? '').pathname).toBe('/health');
    expect(sent?.headers.get('Authorization')).toBe('Bearer access-1');
    expect(sent?.headers.get('X-Client-Version')).toBeTruthy();
  });

  it('uses the fetch that is in place when the call is made, not the one at start-up', async () => {
    const later = jest.fn(async (_request: Request) => json(200, { status: 'ok' }));
    globalThis.fetch = later as unknown as typeof globalThis.fetch;

    await api.GET('/health', { signal });

    expect(later).toHaveBeenCalledTimes(1);
    expect(later.mock.calls[0]?.[0].headers.has('Authorization')).toBe(false);
  });

  it('throws bad_response when /health answers with no body', async () => {
    globalThis.fetch = jest.fn(
      async () => new Response(null, { status: 204 }),
    ) as unknown as typeof globalThis.fetch;

    await expect(health()).rejects.toMatchObject({ reason: 'bad_response' });
  });
});

describe('createApiFetch with a refresh (MOD-03-MOB-01)', () => {
  const expired = {
    ...problem,
    status: 401,
    title: 'Session expired',
    reason: 'session_expired',
  };
  const withRefresh = (
    respond: (request: Request) => Promise<Response>,
    options: {
      token?: string | null;
      expiresAt?: number | null;
      renewed?: () => Promise<string | null>;
    } = {},
  ) => {
    const fetch = jest.fn(respond);
    const refresh = jest.fn(options.renewed ?? (() => Promise.resolve('access-2')));
    const apiFetch = createApiFetch({
      fetch: fetch as unknown as typeof globalThis.fetch,
      timeoutMs: 1_000,
      platform: 'ios',
      version: '1.2.3',
      accessToken: () => ('token' in options ? (options.token ?? null) : 'access-1'),
      accessTokenExpiresAt: () => options.expiresAt ?? null,
      now: () => 1_000_000,
      refresh,
    });
    const auth = (call: number) => fetch.mock.calls[call]?.[0].headers.get('Authorization');
    return { apiFetch, fetch, refresh, auth };
  };
  const post = () =>
    new Request('http://localhost:4000/v1/thing', { method: 'POST', body: '{"a":1}' });

  it('renews a token about to end before the call, not after a 401', async () => {
    const { apiFetch, refresh, auth } = withRefresh(async () => json(200, {}), {
      expiresAt: 1_000_000 + REFRESH_AHEAD_MS,
    });
    await apiFetch(request());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(auth(0)).toBe('Bearer access-2');
  });

  it('keeps a token with time left', async () => {
    const { apiFetch, refresh, auth } = withRefresh(async () => json(200, {}), {
      expiresAt: 1_000_000 + REFRESH_AHEAD_MS + 1,
    });
    await apiFetch(request());
    expect(refresh).not.toHaveBeenCalled();
    expect(auth(0)).toBe('Bearer access-1');
  });

  it('sends a call answered 401 once more, body and all, with the renewed token', async () => {
    let calls = 0;
    const bodies: string[] = [];
    const { apiFetch, fetch, refresh, auth } = withRefresh(async (sent) => {
      bodies.push(await sent.text());
      calls += 1;
      return calls === 1 ? json(401, expired) : json(200, { ok: true });
    });
    const response = await apiFetch(post());
    expect(await response.json()).toEqual({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect([auth(0), auth(1)]).toEqual(['Bearer access-1', 'Bearer access-2']);
    expect(bodies).toEqual(['{"a":1}', '{"a":1}']);
  });

  it('tries once only: a second 401 reaches the caller', async () => {
    const { apiFetch, fetch, refresh } = withRefresh(async () => json(401, expired));
    await expect(apiFetch(request())).rejects.toMatchObject({ status: 401 });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('passes the 401 on when the session has ended', async () => {
    const { apiFetch, fetch } = withRefresh(async () => json(401, expired), {
      renewed: () => Promise.resolve(null),
    });
    await expect(apiFetch(request())).rejects.toMatchObject({ reason: 'session_expired' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not send a signed call whose session has ended', async () => {
    const { apiFetch, fetch } = withRefresh(async () => json(200, {}), {
      expiresAt: 1_000_000,
      renewed: () => Promise.resolve(null),
    });
    await expect(apiFetch(request())).rejects.toMatchObject({
      status: 401,
      reason: 'session_expired',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('renews after an expired token (unauthenticated) as after a revoked one', async () => {
    let calls = 0;
    const { apiFetch, refresh } = withRefresh(async () => {
      calls += 1;
      return calls === 1 ? json(401, { ...expired, reason: 'unauthenticated' }) : json(200, {});
    });
    await expect(apiFetch(request())).resolves.toMatchObject({ status: 200 });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('never sends a wrong current password twice: other 401s are not retried', async () => {
    const { apiFetch, fetch, refresh } = withRefresh(async () =>
      json(401, { ...expired, title: 'Wrong password', reason: 'invalid_credentials' }),
    );
    await expect(apiFetch(post())).rejects.toMatchObject({ reason: 'invalid_credentials' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does not renew for other errors, or when no member is signed in', async () => {
    const forbidden = withRefresh(async () => json(403, { ...problem, status: 403 }));
    await expect(forbidden.apiFetch(request())).rejects.toMatchObject({ status: 403 });
    expect(forbidden.refresh).not.toHaveBeenCalled();
    const anonymous = withRefresh(async () => json(401, expired), { token: null });
    await expect(anonymous.apiFetch(request())).rejects.toMatchObject({ status: 401 });
    expect(anonymous.refresh).not.toHaveBeenCalled();
  });
});

describe('setAccessTokenRefresh', () => {
  afterEach(() => {
    setAccessTokenRefresh(null);
    useSessionStore.getState().clear();
  });

  it("renews the app's token through the auth client's handler", async () => {
    let calls = 0;
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      return calls === 1
        ? json(401, { ...problem, status: 401, reason: 'session_expired' })
        : json(200, { status: 'ok' });
    });
    const handler = jest.fn(() => Promise.resolve('access-2'));
    setAccessTokenRefresh(handler);
    useSessionStore.getState().setAccessToken('access-1');
    await expect(api.GET('/health')).resolves.toMatchObject({ data: { status: 'ok' } });
    expect(handler).toHaveBeenCalledTimes(1);
    fetch.mockRestore();
  });

  it('passes the 401 on while no handler is set', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => json(401, { ...problem, status: 401 }));
    useSessionStore.getState().setAccessToken('access-1');
    await expect(api.GET('/health')).rejects.toMatchObject({ status: 401 });
    fetch.mockRestore();
  });
});
