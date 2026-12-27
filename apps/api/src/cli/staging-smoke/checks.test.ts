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

/** The deployed commit, and the worker's answers on `/health/worker` (P-1153). */
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OLD_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const WORKER_CHECK = 'edge: the worker on 0123456 beat within 90 s';
const beat = (version: string, age = 12, status = 200) =>
  new Response(
    JSON.stringify({
      status: status === 200 ? 'up' : 'down',
      at: '2026-11-29T11:59:48.000Z',
      age_seconds: age,
      version,
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
const noBeat = () =>
  new Response(JSON.stringify({ status: 'down', detail: 'no heartbeat' }), { status: 503 });

/** An edge that answers the worker's beat on `/health/worker` and passes the rest on. */
const withWorker =
  (edge: Handler, worker: Handler = () => beat(SHA)): Handler =>
  (url, init) =>
    url.pathname === '/health/worker' ? worker(url, init) : edge(url, init);

/** Routes the edge and origin to handlers and everything else to the local stand-in. */
const fakeFetch =
  (edge: Handler, origin: Handler): FetchLike =>
  async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === API) return edge(url, init);
    if (url.origin === new URL(ORIGIN).origin) return origin(url, init);
    return fetch(input, init);
  };

const ready = () => new Response('{"status":"ready"}', { status: 200 });
const healthy = fakeFetch(withWorker(ready), () => problem404());

const options = (overrides: Partial<StagingSmokeOptions> = {}): StagingSmokeOptions => ({
  apiUrl: API,
  originUrl: ORIGIN,
  storage,
  fetch: healthy,
  // Waiting moves the stand-in's clock instead of the test's.
  sleep: async (ms) => {
    clock = new Date(clock.getTime() + ms);
  },
  now: () => clock.getTime(),
  runId: 'test',
  expectedVersion: SHA,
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
      WORKER_CHECK,
      'origin: /ready is refused',
      'origin: /health is refused',
      'origin: /health/worker is refused',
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
      withWorker(() => new Response('{}', { status: 200 })),
      () => new Response('{}', { status: 200 }),
    );
    expect(failed(await runStagingSmoke(options({ fetch: open })))).toEqual([
      'origin: /ready is refused',
      'origin: /health is refused',
      'origin: /health/worker is refused',
      'origin: forged Cloudflare headers are refused',
    ]);
  });

  test("fails when the 404 is the host's own and not the origin lock's", async () => {
    const hostNotFound = fakeFetch(
      withWorker(() => new Response('{}', { status: 200 })),
      () => new Response('Application not found', { status: 404 }),
    );
    const results = await runStagingSmoke(options({ fetch: hostNotFound }));
    expect(failed(results)).toHaveLength(4);
    expect(results[3]?.detail).toContain('not the origin lock');
  });

  test('fails when the 404 problem has another reason', async () => {
    const otherReason = fakeFetch(
      withWorker(() => new Response('{}', { status: 200 })),
      () =>
        new Response(JSON.stringify({ reason: 'gone' }), {
          status: 404,
          headers: { 'Content-Type': 'application/problem+json' },
        }),
    );
    const results = await runStagingSmoke(options({ fetch: otherReason }));
    expect(results[3]).toMatchObject({ ok: false, detail: '404 with reason gone' });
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
    // The edge never answers the worker's beat either: an empty 503 is no heartbeat.
    expect(results[2]).toMatchObject({ ok: false, detail: 'no heartbeat in 180 s' });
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

// P-1153 (TRX-927): the deploy smoke waits up to 3 minutes for a fresh beat on the deployed commit.
describe('runStagingSmoke: the worker on the deployed commit', () => {
  /** Runs the smoke with these answers on `/health/worker`, in order (the last repeats). */
  const runWorker = async (
    answers: (() => Response)[],
    overrides: Partial<StagingSmokeOptions> = {},
  ) => {
    const polls: RequestInit[] = [];
    const sleeps: number[] = [];
    const start = clock.getTime();
    const worker: Handler = (_url, init) => {
      polls.push(init ?? {});
      const answer = answers[Math.min(polls.length, answers.length) - 1];
      if (answer === undefined) throw new Error('no answer');
      return answer();
    };
    const results = await runStagingSmoke(
      options({
        fetch: fakeFetch(withWorker(ready, worker), () => problem404()),
        sleep: async (ms) => {
          sleeps.push(ms);
          clock = new Date(clock.getTime() + ms);
        },
        ...overrides,
      }),
    );
    const result = results.find((r) => r.name.startsWith('edge: the worker on'));
    // Only the worker's waits: the expiry check sleeps 5 s after it.
    const workerSleeps = sleeps.slice(0, polls.length - 1);
    return { results, result, polls, workerSleeps, start };
  };

  test('passes on the first poll and stops polling', async () => {
    const { results, result, polls, workerSleeps } = await runWorker([() => beat(SHA)]);
    expect(failed(results)).toEqual([]);
    expect(result).toEqual({
      name: WORKER_CHECK,
      ok: true,
      detail: 'version 0123456789ab, age 12 s',
    });
    expect(polls).toHaveLength(1);
    expect(workerSleeps).toEqual([]);
  });

  test('asks past any cache, with a per-request timeout', async () => {
    const { polls } = await runWorker([() => beat(SHA)]);
    expect(new Headers(polls[0]?.headers).get('cache-control')).toBe('no-store');
    expect(polls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(polls[0]?.signal?.aborted).toBe(false);
  });

  test('passes once the new commit beats, after the old one is seen twice', async () => {
    const { result, polls, workerSleeps } = await runWorker([
      () => beat(OLD_SHA),
      () => beat(OLD_SHA),
      () => beat(SHA, 3),
    ]);
    expect(result).toMatchObject({ ok: true, detail: 'version 0123456789ab, age 3 s' });
    expect(polls).toHaveLength(3);
    expect(workerSleeps).toEqual([10_000, 10_000]);
  });

  test('passes after 503s while the worker starts', async () => {
    const { result, polls } = await runWorker([noBeat, noBeat, noBeat, () => beat(SHA)]);
    expect(result?.ok).toBe(true);
    expect(polls).toHaveLength(4);
  });

  test('keeps polling through a network error', async () => {
    const { result, polls } = await runWorker([
      () => {
        throw new TypeError('fetch failed');
      },
      () => beat(SHA),
    ]);
    expect(result?.ok).toBe(true);
    expect(polls).toHaveLength(2);
  });

  test('fails when the window ends on another version, naming only the last version and age', async () => {
    const { result, polls, start } = await runWorker([() => beat(OLD_SHA, 20)]);
    expect(result).toEqual({
      name: WORKER_CHECK,
      ok: false,
      detail: 'no matching heartbeat in 180 s; last version fedcba987654, age 20 s',
    });
    // Polled at 0, 10, …, 180 s and no longer.
    expect(polls).toHaveLength(19);
    expect(clock.getTime() - start).toBeGreaterThanOrEqual(180_000);
  });

  test('fails when the version matches but the beat is older than 90 s', async () => {
    const { result } = await runWorker([() => beat(SHA, 91)]);
    expect(result).toMatchObject({
      ok: false,
      detail: 'no matching heartbeat in 180 s; last version 0123456789ab, age 91 s',
    });
    // The boundary itself passes.
    expect((await runWorker([() => beat(SHA, 90)])).result?.ok).toBe(true);
  });

  test('fails when the answer is not up, even on the right version and age', async () => {
    const down = () =>
      new Response(JSON.stringify({ status: 'down', age_seconds: 5, version: SHA }), {
        status: 200,
      });
    expect((await runWorker([down])).result?.ok).toBe(false);
  });

  test('fails with "no heartbeat" and never repeats the body or any other text', async () => {
    const leaky = () =>
      new Response(
        JSON.stringify({ status: 'down', detail: 'redis://user:hunter2@cache.example.test' }),
        { status: 503 },
      );
    const { result } = await runWorker([
      leaky,
      () => new Response('<html>vendor</html>', { status: 502 }),
    ]);
    expect(result).toMatchObject({ ok: false, detail: 'no heartbeat in 180 s' });
    expect(result?.detail).not.toContain('hunter2');
    expect(result?.detail).not.toContain('vendor');
  });

  test('cuts a long or odd version to 12 characters in the detail', async () => {
    const { result } = await runWorker([
      () => beat('v1 <script>alert(1)</script>'.padEnd(64, 'x')),
    ]);
    expect(result?.detail).toBe(
      'no matching heartbeat in 180 s; last version v1??script?a, age 12 s',
    );
  });

  test('reports an unknown age or version when the answer lacks one', async () => {
    const versionOnly = () =>
      new Response(JSON.stringify({ status: 'down', version: OLD_SHA }), { status: 503 });
    const ageOnly = () =>
      new Response(JSON.stringify({ status: 'down', age_seconds: 400 }), { status: 503 });
    expect((await runWorker([versionOnly])).result?.detail).toBe(
      'no matching heartbeat in 180 s; last version fedcba987654, age unknown',
    );
    expect((await runWorker([ageOnly])).result?.detail).toBe(
      'no matching heartbeat in 180 s; last version none, age 400 s',
    );
    const notAnObject = () => new Response('null', { status: 503 });
    expect((await runWorker([notAnObject])).result?.detail).toBe('no heartbeat in 180 s');
  });

  test('without an expected version, passes on any fresh beat', async () => {
    const { result } = await runWorker([() => beat(OLD_SHA)], { expectedVersion: undefined });
    expect(result).toEqual({
      name: 'edge: the worker on any version beat within 90 s',
      ok: true,
      detail: 'version fedcba987654, age 12 s',
    });
    // A blank one (an empty variable in CD) counts as unset.
    expect((await runWorker([() => beat(OLD_SHA)], { expectedVersion: '  ' })).result?.ok).toBe(
      true,
    );
    // Still fails on a stale beat.
    expect(
      (await runWorker([() => beat(OLD_SHA, 120)], { expectedVersion: undefined })).result?.ok,
    ).toBe(false);
  });

  test('honours a shorter window and poll, and never sleeps past the window', async () => {
    const { result, polls, workerSleeps } = await runWorker([noBeat], {
      workerWaitMs: 25_000,
      workerPollMs: 10_000,
    });
    expect(result).toMatchObject({ ok: false, detail: 'no heartbeat in 25 s' });
    expect(polls).toHaveLength(4);
    expect(workerSleeps).toEqual([10_000, 10_000, 5_000]);
  });
});
