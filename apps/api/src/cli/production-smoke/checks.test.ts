import { describe, expect, test } from 'bun:test';
import type { FetchLike } from '../staging-smoke/checks';
import { runProductionSmoke, type ProductionSmokeOptions } from './checks';

// P-1257 (TRX-1031): the production smoke against an in-process fake of the edge and the origin.
// No request leaves the process: the fake refuses any other host, and every request it sees is
// recorded, so the tests prove the checks only read.

const API = 'https://api.1minitman.example.com';
const ORIGIN = 'https://api-production-ab12.up.railway.app';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OLD_SHA = 'fedcba9876543210fedcba9876543210fedcba98';

const json = (body: unknown, status = 200, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': type } });
const problem404 = () =>
  json({ status: 404, reason: 'not_found' }, 404, 'application/problem+json');

const HEALTH = (over: Record<string, unknown> = {}) => ({
  status: 'ok',
  service: 'api',
  version: SHA,
  environment: 'production',
  time: '2026-12-29T12:00:00.000Z',
  ...over,
});
const BEAT = { status: 'up', at: '2026-12-29T11:59:50.000Z', age_seconds: 10, version: SHA };
const CONFIG = {
  update: {
    state: 'none',
    min_supported: null,
    latest: null,
    store_url: null,
    download_mb: null,
    min_os_version: null,
    release_notes_key: null,
    runtime_version: null,
  },
  maintenance: null,
  config: {},
  flags: { 'payments.flutterwave_web': true },
  locales: [{ code: 'en', native_name: 'English' }],
  countries: [],
  i18n: { en: 1, pcm: 0, fr: 0 },
  contacts: {},
  oauth: { google_web_client_id: null, apple_services_id: null },
  sign_in: { phone: false },
};
const SITE_CONFIG = {
  banner: null,
  maintenance: { enabled: false, message: null, until: null, status_url: null, exempt_forms: [] },
  app: {
    ios: { status: 'coming_soon', url: null, app_store_id: null, provider_token: null },
    android: { status: 'coming_soon', url: null, package_name: null },
    countries_available: [],
    min_os: { ios: null, android: null },
    cta_label: null,
    badge_assets: {},
    qr_target: null,
  },
  locales: [{ code: 'en', native_name: 'English', enabled: true }],
  contacts: {},
  help_cache_limit: null,
};
const PLANS = {
  plans: [
    {
      code: 'free',
      rank: 0,
      name_key: 'plan.free',
      tagline_key: null,
      key_perk_keys: [],
      tier_colour: { light: '#858583', dark: '#737371' },
      prices: [],
    },
  ],
  compare_rows: [],
};

type Route = (url: URL, init?: RequestInit) => Response;
const EDGE: Record<string, Route> = {
  '/health': () => json(HEALTH()),
  '/ready': () => json({ status: 'ready' }),
  '/health/worker': () => json(BEAT),
  '/v1/config': () => json(CONFIG),
  '/public/v1/config': () => json(SITE_CONFIG),
  '/public/v1/plans': () => json(PLANS),
};

/** A fake edge and origin; `seen` records every request, `over` replaces an edge route. */
const fake = (over: Record<string, Route> = {}, origin: Route = () => problem404()) => {
  const seen: { method: string; url: string }[] = [];
  const doFetch: FetchLike = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push({ method: init?.method ?? 'GET', url: url.toString() });
    if (url.origin === API) {
      const route = over[url.pathname] ?? EDGE[url.pathname];
      return route ? route(url, init) : new Response('no route', { status: 404 });
    }
    if (url.origin === ORIGIN) return origin(url, init);
    throw new Error(`the smoke tried to reach ${url.origin}`);
  };
  return { doFetch, seen };
};

const run = (fetch: FetchLike, over: Partial<ProductionSmokeOptions> = {}) => {
  let clock = 0;
  return runProductionSmoke({
    apiUrl: API,
    originUrl: ORIGIN,
    expectedVersion: SHA,
    fetch,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    workerWaitMs: 30_000,
    workerPollMs: 10_000,
    ...over,
  });
};
const failed = (results: Awaited<ReturnType<typeof runProductionSmoke>>) =>
  results.filter((r) => !r.ok).map((r) => r.name);

describe('runProductionSmoke', () => {
  test('passes every check, and only ever reads', async () => {
    const { doFetch, seen } = fake();
    const results = await run(doFetch);
    expect(failed(results)).toEqual([]);
    expect(results.map((r) => r.name)).toEqual([
      'edge: /health reports production',
      'edge: /ready is 200',
      'edge: a client-sent origin secret is overwritten',
      'edge: the worker on 0123456 beat within 90 s',
      'origin: /ready is refused',
      'origin: /health is refused',
      'origin: /health/worker is refused',
      'origin: forged Cloudflare headers are refused',
      'edge: GET /v1/config matches its contract',
      'edge: GET /public/v1/config matches its contract',
      'edge: GET /public/v1/plans matches its contract',
    ]);
    expect(new Set(seen.map((s) => s.method))).toEqual(new Set(['GET']));
    expect(seen.find((s) => s.url.includes('/v1/config?'))?.url).toBe(
      `${API}/v1/config?platform=web&version=0.0.0`,
    );
    expect(results[0]?.detail).toBe('production, version 0123456789ab');
  });

  test('stops at once when /health names another environment, or cannot be read', async () => {
    for (const [route, detail] of [
      [() => json(HEALTH({ environment: 'staging' })), 'the API reports staging, not production'],
      [() => json({ status: 'ok' }), 'the answer does not match its contract at "service"'],
      [() => new Response('<html>', { status: 200 }), 'the answer is not JSON'],
      [() => json(HEALTH(), 503), 'expected 200, got 503'],
    ] as const) {
      const { doFetch, seen } = fake({ '/health': route });
      const results = await run(doFetch);
      expect(results).toEqual([{ name: 'edge: /health reports production', ok: false, detail }]);
      expect(seen).toHaveLength(1);
    }
  });

  test('fails /health on another commit; passes any commit when none is expected', async () => {
    const old = fake({ '/health': () => json(HEALTH({ version: OLD_SHA })) });
    const results = await run(old.doFetch);
    expect(results).toHaveLength(1);
    expect(results[0]?.detail).toBe('version fedcba987654, not the deployed commit');
    const any = fake({
      '/health': () => json(HEALTH({ version: OLD_SHA })),
      '/health/worker': () => json({ ...BEAT, version: OLD_SHA }),
    });
    const loose = await run(any.doFetch, { expectedVersion: undefined });
    expect(failed(loose)).toEqual([]);
  });

  test('fails the edge checks when the edge refuses', async () => {
    const { doFetch } = fake({ '/ready': () => json({}, 403) });
    expect(failed(await run(doFetch))).toEqual([
      'edge: /ready is 200',
      'edge: a client-sent origin secret is overwritten',
    ]);
  });

  test('fails the worker check when no fresh beat on the commit comes in time', async () => {
    const { doFetch } = fake({ '/health/worker': () => json({ ...BEAT, version: OLD_SHA }) });
    const results = await run(doFetch);
    expect(failed(results)).toEqual(['edge: the worker on 0123456 beat within 90 s']);
    expect(results.find((r) => !r.ok)?.detail).toBe(
      'no matching heartbeat in 30 s; last version fedcba987654, age 10 s',
    );
  });

  test('fails the origin checks when the origin answers, or answers with its own 404', async () => {
    const open = fake({}, () => json({ status: 'ready' }));
    expect(failed(await run(open.doFetch))).toEqual([
      'origin: /ready is refused',
      'origin: /health is refused',
      'origin: /health/worker is refused',
      'origin: forged Cloudflare headers are refused',
    ]);
    const plain = fake({}, () => new Response('Not Found', { status: 404 }));
    const results = await run(plain.doFetch);
    expect(results.find((r) => r.name === 'origin: /ready is refused')?.detail).toBe(
      '404 without application/problem+json: not the origin lock',
    );
  });

  test('fails a public read whose answer breaks its contract', async () => {
    const { doFetch } = fake({
      '/v1/config': () => json({ ...CONFIG, flags: { x: 'on' } }),
      '/public/v1/config': () => json({ ...SITE_CONFIG, locales: 'en' }),
      '/public/v1/plans': () => json({ plans: [{ code: 'platinum' }] }),
    });
    const results = await run(doFetch);
    expect(failed(results)).toEqual([
      'edge: GET /v1/config matches its contract',
      'edge: GET /public/v1/config matches its contract',
      'edge: GET /public/v1/plans matches its contract',
    ]);
    expect(results.at(-1)?.detail).toContain('does not match its contract at "plans.0.');
  });
});
