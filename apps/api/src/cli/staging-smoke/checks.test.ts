import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { startLocalS3 } from '@1minitman/storage/testing';
import { createR2Storage } from '../../platform/storage';
import { runStagingSmoke, type FetchLike, type StagingSmokeOptions } from './checks';

// The smoke checks run against the local R2 stand-in (which checks SigV4 and expiry as R2 does)
// and a fake edge and origin, so the script is proven before anyone points it at staging.

let clock = new Date('2026-11-29T12:00:00Z');
const local = startLocalS3({ now: () => clock });
afterAll(() => local.stop());

const storage = createR2Storage({
  endpoint: local.endpoint,
  ...local.credentials,
  buckets: {
    quarantine: 'staging-media-quarantine',
    originals: 'staging-media-originals',
    variants: 'staging-media-variants',
    exports: 'staging-exports',
    backups: 'staging-backups',
  },
  now: () => clock,
});

const API = 'https://api.staging.example.test';
const ORIGIN = 'https://origin.example.test/';

const problem404 = () =>
  new Response(JSON.stringify({ status: 404, reason: 'not_found' }), {
    status: 404,
    headers: { 'Content-Type': 'application/problem+json' },
  });

type Handler = (url: URL, init?: RequestInit) => Response;

/** Routes the edge and origin to handlers and everything else to the local stand-in. */
const fakeFetch =
  (edge: Handler, origin: Handler): FetchLike =>
  async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === API) return edge(url, init);
    if (url.origin === new URL(ORIGIN).origin) return origin(url, init);
    return fetch(input, init);
  };

const healthy = fakeFetch(
  () => new Response('{"status":"ready"}', { status: 200 }),
  () => problem404(),
);

const options = (overrides: Partial<StagingSmokeOptions> = {}): StagingSmokeOptions => ({
  apiUrl: API,
  originUrl: ORIGIN,
  storage,
  fetch: healthy,
  // Waiting moves the stand-in's clock instead of the test's.
  sleep: async (ms) => {
    clock = new Date(clock.getTime() + ms);
  },
  runId: 'test',
  ...overrides,
});

const failed = (results: Awaited<ReturnType<typeof runStagingSmoke>>) =>
  results.filter((r) => !r.ok).map((r) => r.name);

beforeEach(() => {
  local.objects.clear();
  clock = new Date('2026-11-29T12:00:00Z');
});

describe('runStagingSmoke', () => {
  test('passes every check against a locked origin and a store that checks signatures', async () => {
    const results = await runStagingSmoke(options());
    expect(failed(results)).toEqual([]);
    expect(results.map((r) => r.name)).toEqual([
      'edge: /ready is 200',
      'edge: a client-sent origin secret is overwritten',
      'origin: /ready is refused',
      'origin: /health is refused',
      'origin: forged Cloudflare headers are refused',
      'r2: the declared type and size are accepted',
      'r2: a second PUT to a completed upload is refused',
      'r2: another type is refused',
      'r2: another size is refused',
      'r2: an expired URL is refused',
      'r2: test objects deleted',
    ]);
    // Nothing is left in quarantine.
    expect(local.objects.size).toBe(0);
  });

  test('fails when the origin answers a direct call', async () => {
    const open = fakeFetch(
      () => new Response('{}', { status: 200 }),
      () => new Response('{}', { status: 200 }),
    );
    expect(failed(await runStagingSmoke(options({ fetch: open })))).toEqual([
      'origin: /ready is refused',
      'origin: /health is refused',
      'origin: forged Cloudflare headers are refused',
    ]);
  });

  test("fails when the 404 is the host's own and not the origin lock's", async () => {
    const hostNotFound = fakeFetch(
      () => new Response('{}', { status: 200 }),
      () => new Response('Application not found', { status: 404 }),
    );
    const results = await runStagingSmoke(options({ fetch: hostNotFound }));
    expect(failed(results)).toHaveLength(3);
    expect(results[2]?.detail).toContain('not the origin lock');
  });

  test('fails when the 404 problem has another reason', async () => {
    const otherReason = fakeFetch(
      () => new Response('{}', { status: 200 }),
      () =>
        new Response(JSON.stringify({ reason: 'gone' }), {
          status: 404,
          headers: { 'Content-Type': 'application/problem+json' },
        }),
    );
    const results = await runStagingSmoke(options({ fetch: otherReason }));
    expect(results[2]).toMatchObject({ ok: false, detail: '404 with reason gone' });
  });

  test('fails when the edge does not answer 200, and reports a network error', async () => {
    let calls = 0;
    const broken = fakeFetch(
      () => {
        calls += 1;
        if (calls === 1) throw new Error('connection refused');
        return new Response('', { status: 503 });
      },
      () => problem404(),
    );
    const results = await runStagingSmoke(options({ fetch: broken }));
    expect(results[0]).toMatchObject({ ok: false, detail: 'connection refused' });
    expect(results[1]).toMatchObject({ ok: false, detail: 'expected 200, got 503' });
  });

  test('fails every refusal when the store accepts any upload', async () => {
    const lax: FetchLike = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === new URL(local.endpoint).origin && init?.method === 'PUT') {
        return new Response('', { status: 200 });
      }
      return healthy(input, init);
    };
    expect(failed(await runStagingSmoke(options({ fetch: lax })))).toEqual([
      'r2: a second PUT to a completed upload is refused',
      'r2: another type is refused',
      'r2: another size is refused',
      'r2: an expired URL is refused',
    ]);
  });
});
