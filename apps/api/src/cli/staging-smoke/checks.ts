import { trimTrailingSlashes } from '@1minitman/storage';
import type { ObjectStorage } from '../../platform/storage';

// The staging smoke checks of MOD-00-OPS-02: MOD-00 API gate item 6 (`/ready` is 200 through
// Cloudflare and refused at the origin, GAP-MOD00-37) and the three presign refusals on real R2
// (type, size, expiry; GAP-MOD00-38). The entry point is ../staging-smoke.ts.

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
}

/** The type of every not-found problem document (1MM-STD-13); Railway's own 404 is plain text. */
const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** A client-supplied origin secret the edge must overwrite, and a documentation-range address. */
const FORGED_SECRET = 'forged-by-the-smoke-check-not-the-real-secret';
const FORGED_CLIENT_IP = '192.0.2.10';

/** The expiry test signs for one second and waits past it, with room for clock skew. */
const SHORT_LIFE_SECONDS = 1;
const EXPIRY_WAIT_MS = 5000;

const UPLOAD_BYTES = 1024;
const UPLOAD_TYPE = 'image/jpeg';

const joinUrl = (base: string, path: string) => new URL(path, `${trimTrailingSlashes(base)}/`);

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const runStagingSmoke = async (options: StagingSmokeOptions): Promise<SmokeCheck[]> => {
  const doFetch: FetchLike = options.fetch ?? fetch;
  const sleep = options.sleep ?? realSleep;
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

  const expectStatus = async (res: Response, status: number) => {
    // Drain the body so the connection is released.
    const body = await res.text();
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}`);
    return body;
  };

  /** The origin lock's answer: 404 `not_found` as a problem document, not the host's own 404. */
  const expectOriginRefusal = async (res: Response) => {
    const body = await expectStatus(res, 404);
    const type = res.headers.get('content-type') ?? '';
    if (!type.startsWith(PROBLEM_CONTENT_TYPE)) {
      throw new Error(`404 without ${PROBLEM_CONTENT_TYPE}: not the origin lock`);
    }
    const reason = (JSON.parse(body) as { reason?: unknown }).reason;
    if (reason !== 'not_found') throw new Error(`404 with reason ${String(reason)}`);
    return '404 not_found from the origin lock';
  };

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

  // ---- At the origin directly (gate item 6, second half; GAP-MOD00-37 (b))
  await check('origin: /ready is refused', async () =>
    expectOriginRefusal(await get(options.originUrl, 'ready')),
  );
  await check('origin: /health is refused', async () =>
    expectOriginRefusal(await get(options.originUrl, 'health')),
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
