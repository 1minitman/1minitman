import { WORKER_HEARTBEAT_STALE_SECONDS } from '@1minitman/contracts';
import { trimTrailingSlashes } from '@1minitman/storage';
import type { ObjectStorage } from '../../platform/storage';

// The staging smoke checks of MOD-00-OPS-02: MOD-00 API gate item 6 (`/ready` is 200 through
// Cloudflare and refused at the origin, GAP-MOD00-37) and the three presign refusals on real R2
// (type, size, expiry; GAP-MOD00-38). The entry point is ../staging-smoke.ts.
// P-1153 (TRX-927, extends TRX-863): the deploy smoke also waits for a fresh worker heartbeat on
// the deployed commit through the edge (`/health/worker`); the API's own `/ready` stays independent
// of the worker. The heartbeat key is shared by every worker replica, so one fresh beat on the
// commit proves one worker on it is alive, not that every replica is.

export interface SmokeCheck {
  name: string;
  ok: boolean;
  /** What was seen; never a secret, a signed URL or a header value. */
  detail: string;
}

/** `fetch` as the checks use it. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface StagingSmokeOptions {
  /** The API as members reach it, through Cloudflare (`https://<api host>`). */
  apiUrl: string;
  /** The api service's own Railway address, which must refuse everything. */
  originUrl: string;
  /** The storage port on the staging buckets (media token). */
  storage: ObjectStorage;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** Makes the object keys unique per run. */
  runId?: string;
  /** The commit the worker must report (`GITHUB_SHA` in CD); unset, any fresh beat passes. */
  expectedVersion?: string;
  /** How long to wait for the worker's beat (default 3 min, inside the job's 15 min timeout). */
  workerWaitMs?: number;
  /** The pause between polls of `/health/worker` (default 10 s). */
  workerPollMs?: number;
  /** The clock the worker wait is measured on, in milliseconds. */
  now?: () => number;
}

/** The type of every not-found problem document (1MM-STD-13); Railway's own 404 is plain text. */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** A client-supplied origin secret the edge must overwrite, and a documentation-range address. */
export const FORGED_SECRET = 'forged-by-the-smoke-check-not-the-real-secret';
export const FORGED_CLIENT_IP = '192.0.2.10';

/** The expiry test signs for one second and waits past it, with room for clock skew. */
const SHORT_LIFE_SECONDS = 1;
const EXPIRY_WAIT_MS = 5000;

const UPLOAD_BYTES = 1024;
const UPLOAD_TYPE = 'image/jpeg';

/** The worker wait (P-1153): 3 minutes, polled every 10 s, each request cut off after 10 s. */
const WORKER_WAIT_MS = 180_000;
const WORKER_POLL_MS = 10_000;
const WORKER_REQUEST_TIMEOUT_MS = 10_000;
/** How much of the reported version a failure shows. */
const VERSION_SHOWN = 12;

export const joinUrl = (base: string, path: string) =>
  new URL(path, `${trimTrailingSlashes(base)}/`);

/** The fields of a `/health/worker` answer the smoke reads; anything else is dropped. */
const readBeat = (text: string): { status?: unknown; version?: string; age?: number } => {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof body !== 'object' || body === null) return {};
  const { status, version, age_seconds: age } = body as Record<string, unknown>;
  return {
    status,
    version: typeof version === 'string' ? version : undefined,
    age: typeof age === 'number' && Number.isFinite(age) ? age : undefined,
  };
};

/** A version as a detail shows it: the first 12 characters, anything unusual masked. */
export const shownVersion = (version: string) =>
  version.slice(0, VERSION_SHOWN).replace(/[^\w.-]/g, '?');

export const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads the body (releasing the connection) and checks the status. */
export const expectStatus = async (res: Response, status: number) => {
  const body = await res.text();
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}`);
  return body;
};

/** The origin lock's answer: 404 `not_found` as a problem document, not the host's own 404. */
export const expectOriginRefusal = async (res: Response) => {
  const body = await expectStatus(res, 404);
  const type = res.headers.get('content-type') ?? '';
  if (!type.startsWith(PROBLEM_CONTENT_TYPE)) {
    throw new Error(`404 without ${PROBLEM_CONTENT_TYPE}: not the origin lock`);
  }
  const reason = (JSON.parse(body) as { reason?: unknown }).reason;
  if (reason !== 'not_found') throw new Error(`404 with reason ${String(reason)}`);
  return '404 not_found from the origin lock';
};

/** The worker check's name, as both smoke checks show it. */
export const workerBeatName = (expectedVersion: string | undefined) =>
  `edge: the worker on ${expectedVersion?.slice(0, 7) ?? 'any version'} beat within ${WORKER_HEARTBEAT_STALE_SECONDS} s`;

/**
 * Polls `/health/worker` through the edge until a fresh beat on `expectedVersion` (any version when
 * unset), and answers what it saw; throws when none came in time. Shared by the staging and
 * production smoke checks (P-1257).
 */
export const waitForWorkerBeat = async (options: {
  apiUrl: string;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  expectedVersion: string | undefined;
  workerWaitMs?: number;
  workerPollMs?: number;
}): Promise<string> => {
  const { expectedVersion, sleep, now } = options;
  const doFetch = options.fetch;
  const waitMs = options.workerWaitMs ?? WORKER_WAIT_MS;
  const pollMs = options.workerPollMs ?? WORKER_POLL_MS;
  const deadline = now() + waitMs;
  let last: { version: string; age: string } | undefined;
  for (;;) {
    try {
      // `no-store`, not `no-cache`: the P-1116 guard (cache-guard.test.ts) allows no other
      // literal value beside the header name anywhere in the API source.
      const res = await doFetch(joinUrl(options.apiUrl, 'health/worker'), {
        headers: { 'Cache-Control': 'no-store' },
        redirect: 'manual',
        signal: AbortSignal.timeout(WORKER_REQUEST_TIMEOUT_MS),
      });
      const beat = readBeat(await res.text());
      if (beat.version !== undefined || beat.age !== undefined) {
        last = {
          version: beat.version === undefined ? 'none' : shownVersion(beat.version),
          age: beat.age === undefined ? 'unknown' : `${beat.age} s`,
        };
      }
      if (
        res.status === 200 &&
        beat.status === 'up' &&
        beat.age !== undefined &&
        beat.age <= WORKER_HEARTBEAT_STALE_SECONDS &&
        beat.version !== undefined &&
        (expectedVersion === undefined || beat.version === expectedVersion)
      ) {
        return `version ${shownVersion(beat.version)}, age ${beat.age} s`;
      }
    } catch {
      // A network error or a timed-out request: the worker may still be starting.
    }
    const left = deadline - now();
    if (left <= 0) break;
    await sleep(Math.min(pollMs, left));
  }
  throw new Error(
    last === undefined
      ? `no heartbeat in ${waitMs / 1000} s`
      : `no matching heartbeat in ${waitMs / 1000} s; last version ${last.version}, age ${last.age}`,
  );
};

export const runStagingSmoke = async (options: StagingSmokeOptions): Promise<SmokeCheck[]> => {
  const doFetch: FetchLike = options.fetch ?? fetch;
  const sleep = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const runId = options.runId ?? `${Date.now()}`;
  const results: SmokeCheck[] = [];

  const check = async (name: string, run: () => Promise<string>) => {
    try {
      results.push({ name, ok: true, detail: await run() });
    } catch (error) {
      results.push({ name, ok: false, detail: error instanceof Error ? error.message : 'failed' });
    }
  };

  const get = (base: string, path: string, headers: Record<string, string> = {}) =>
    doFetch(joinUrl(base, path), { headers, redirect: 'manual' });

  // ---- Through Cloudflare (gate item 6, first half)
  await check('edge: /ready is 200', async () => {
    await expectStatus(await get(options.apiUrl, 'ready'), 200);
    return '200';
  });
  await check('edge: a client-sent origin secret is overwritten', async () => {
    await expectStatus(
      await get(options.apiUrl, 'ready', { 'X-Origin-Secret': FORGED_SECRET }),
      200,
    );
    return '200';
  });

  // ---- The worker on this commit is alive (P-1153, TRX-927): poll its heartbeat through the edge.
  // A 503, a network error or another version (the old worker still beating during the rollout)
  // keeps polling; only the version and the age are ever reported, never the body's other text.
  const expectedVersion = options.expectedVersion?.trim() || undefined;
  await check(workerBeatName(expectedVersion), () =>
    waitForWorkerBeat({ ...options, fetch: doFetch, sleep, now, expectedVersion }),
  );

  // ---- At the origin directly (gate item 6, second half; GAP-MOD00-37 (b))
  await check('origin: /ready is refused', async () =>
    expectOriginRefusal(await get(options.originUrl, 'ready')),
  );
  await check('origin: /health is refused', async () =>
    expectOriginRefusal(await get(options.originUrl, 'health')),
  );
  await check('origin: /health/worker is refused', async () =>
    expectOriginRefusal(await get(options.originUrl, 'health/worker')),
  );
  await check('origin: forged Cloudflare headers are refused', async () =>
    expectOriginRefusal(
      await get(options.originUrl, 'ready', {
        'X-Origin-Secret': FORGED_SECRET,
        'CF-Connecting-IP': FORGED_CLIENT_IP,
      }),
    ),
  );

  // ---- Presigned PUT on staging R2 (GAP-MOD00-38: type, size, expiry; P-1053: create-only)
  const keys: string[] = [];
  const declare = (label: string) => {
    const key = `smoke/${runId}/${label}.jpg`;
    keys.push(key);
    return { key, contentType: UPLOAD_TYPE, bytes: UPLOAD_BYTES };
  };
  // Every header the upload answers is sent, as the apps send them (`If-None-Match: *` included,
  // P-1053); only the type is changed where a check asks for another.
  const put = (
    upload: { url: string; headers: Record<string, string> },
    bytes: number,
    contentType: string,
  ) =>
    doFetch(upload.url, {
      method: 'PUT',
      body: new Uint8Array(bytes).fill(0xff),
      headers: { ...upload.headers, 'Content-Type': contentType },
    });

  // Without an accepted upload, the refusals below could be a bad token rather than R2's check.
  await check('r2: the declared type and size are accepted', async () => {
    const upload = options.storage.presignUpload(declare('accepted'));
    await expectStatus(await put(upload, UPLOAD_BYTES, UPLOAD_TYPE), 200);
    return '200';
  });
  // P-1053 (TRX-829): the URL is create-only; R2 refuses a second PUT once the object exists.
  await check('r2: a second PUT to a completed upload is refused', async () => {
    const upload = options.storage.presignUpload(declare('replace'));
    await expectStatus(await put(upload, UPLOAD_BYTES, UPLOAD_TYPE), 200);
    await expectStatus(await put(upload, UPLOAD_BYTES, UPLOAD_TYPE), 412);
    return '412';
  });
  await check('r2: another type is refused', async () => {
    const upload = options.storage.presignUpload(declare('type'));
    await expectStatus(await put(upload, UPLOAD_BYTES, 'image/png'), 403);
    return '403';
  });
  await check('r2: another size is refused', async () => {
    const upload = options.storage.presignUpload(declare('size'));
    await expectStatus(await put(upload, UPLOAD_BYTES + 1, UPLOAD_TYPE), 403);
    return '403';
  });
  await check('r2: an expired URL is refused', async () => {
    const upload = options.storage.presignUpload(declare('expiry'), {
      expiresInSeconds: SHORT_LIFE_SECONDS,
    });
    await sleep(EXPIRY_WAIT_MS);
    await expectStatus(await put(upload, UPLOAD_BYTES, UPLOAD_TYPE), 403);
    return '403';
  });

  // Leave nothing behind in quarantine, including anything a failed refusal let through.
  await check('r2: test objects deleted', async () => {
    for (const key of keys) await options.storage.delete({ bucket: 'quarantine', key });
    return `${keys.length} keys`;
  });

  return results;
};
