import { createApiFetch, parseResponse } from './api';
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
