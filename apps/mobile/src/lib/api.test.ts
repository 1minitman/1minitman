import { useSessionStore } from '@/stores/session';
import { api, createApiFetch, healthQuery, parseResponse } from './api';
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
