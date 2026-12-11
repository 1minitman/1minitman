import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createLogger } from '../logger';
import { EDGE_CITY_HEADER, edgeCity, requestContext } from './middleware';
import { createRouter } from './router';

// MOD-00: a request id on every response and log line; a well-formed inbound id is kept, any
// other is replaced, so a caller cannot write what it likes into the logs.

const log = spyOn(console, 'log').mockImplementation(() => {});
afterEach(() => log.mockClear());

const lines = () =>
  log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

const app = () => {
  const router = createRouter();
  router.use('*', requestContext(createLogger('info')));
  router.get('/ping', (c) => {
    c.get('logger').info('inside');
    return c.text(c.get('requestId'));
  });
  return router;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('requestContext', () => {
  test('a well-formed inbound id is kept, echoed and on every log line', async () => {
    const res = await app().request('/ping', { headers: { 'X-Request-Id': 'req_abcdef12' } });
    expect(res.headers.get('X-Request-Id')).toBe('req_abcdef12');
    expect(await res.text()).toBe('req_abcdef12');
    expect(lines().map((line) => [line.message, line.request_id])).toEqual([
      ['inside', 'req_abcdef12'],
      ['request', 'req_abcdef12'],
    ]);
  });

  test('a malformed inbound id is replaced by a fresh one', async () => {
    for (const bad of ['short', 'has space in it', 'x'.repeat(65), 'quote"and/slash00']) {
      log.mockClear();
      const res = await app().request('/ping', { headers: { 'X-Request-Id': bad } });
      const id = res.headers.get('X-Request-Id') ?? '';
      expect(id).toMatch(UUID);
      expect(lines().every((line) => line.request_id === id)).toBe(true);
    }
  });

  test('no inbound id: a fresh one per request', async () => {
    const [a, b] = await Promise.all([app().request('/ping'), app().request('/ping')]);
    const ids = [a.headers.get('X-Request-Id'), b.headers.get('X-Request-Id')];
    expect(ids.every((id) => UUID.test(id ?? ''))).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe('edgeCity (TRX-182)', () => {
  const cityApp = (trusted: boolean) => {
    const router = createRouter();
    router.use('*', edgeCity({ trusted }));
    router.get('/city', (c) => c.json({ city: c.get('edgeCity') ?? null }));
    return router;
  };
  const city = async (trusted: boolean, headers: Record<string, string>) =>
    ((await (await cityApp(trusted).request('/city', { headers })).json()) as { city: unknown })
      .city;

  test("untrusted: a client's own cf-ipcity is never read", async () => {
    expect(await city(false, { [EDGE_CITY_HEADER]: 'Lagos' })).toBeNull();
  });

  test('trusted: the header is kept as it came; absent stays absent', async () => {
    expect(await city(true, { [EDGE_CITY_HEADER]: 'Abuja' })).toBe('Abuja');
    expect(await city(true, {})).toBeNull();
  });
});
