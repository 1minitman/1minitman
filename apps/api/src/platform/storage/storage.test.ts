import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { ProblemError } from '../errors';
import { OutboundTimeoutError } from '../outbound';
import { startLocalS3 } from '@1minitman/storage/testing';
import {
  clampDownloadSeconds,
  DEFAULT_DOWNLOAD_URL_SECONDS,
  DEFAULT_UPLOAD_URL_SECONDS,
  MAX_UPLOAD_BYTES,
  verifyUpload,
  type UploadDeclaration,
} from './port';
import { createR2Storage, r2ConfigFromEnv, type R2Env } from './r2-storage';

// MOD-00-API-06, definition of done: "A presigned PUT accepts only the declared type and size".
// The R2 adapter runs against the local stand-in, which checks SigV4 as the store does.

let clock = new Date('2026-11-28T12:00:00Z');
const local = startLocalS3({ now: () => clock });
afterAll(() => local.stop());

const buckets = {
  quarantine: 'media-quarantine',
  originals: 'media-originals',
  variants: 'media-variants',
  exports: 'exports',
  backups: 'backups',
};
const storage = createR2Storage({
  endpoint: local.endpoint,
  ...local.credentials,
  buckets,
  now: () => clock,
});

const jpeg = (bytes: number) => new Uint8Array(bytes).fill(0xff);
const declared: UploadDeclaration = {
  key: 'u/0193/m/1.jpg',
  contentType: 'image/jpeg',
  bytes: 2048,
};

const put = (url: string, body: Uint8Array, headers: Record<string, string>) =>
  fetch(url, { method: 'PUT', body, headers });

beforeEach(() => {
  local.objects.clear();
  clock = new Date('2026-11-28T12:00:00Z');
});

describe('presigned PUT (definition of done)', () => {
  test('accepts the declared type and size', async () => {
    const upload = storage.presignUpload(declared);
    const res = await put(upload.url, jpeg(2048), upload.headers);
    expect(res.status).toBe(200);
    const stored = local.objects.get(`media-quarantine/${declared.key}`);
    expect(stored?.contentType).toBe('image/jpeg');
    expect(stored?.body.byteLength).toBe(2048);
  });

  test('refuses another type', async () => {
    const upload = storage.presignUpload(declared);
    const res = await put(upload.url, jpeg(2048), { 'Content-Type': 'image/png' });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('SignatureDoesNotMatch');
    expect(local.objects.size).toBe(0);
  });

  test('refuses a missing type', async () => {
    const upload = storage.presignUpload(declared);
    const res = await fetch(upload.url, { method: 'PUT', body: new Blob([jpeg(2048)]) });
    expect(res.status).toBe(403);
    expect(local.objects.size).toBe(0);
  });

  test('refuses a larger body', async () => {
    const upload = storage.presignUpload(declared);
    const res = await put(upload.url, jpeg(2049), upload.headers);
    expect(res.status).toBe(403);
    expect(local.objects.size).toBe(0);
  });

  test('refuses a smaller body', async () => {
    const upload = storage.presignUpload(declared);
    const res = await put(upload.url, jpeg(2047), upload.headers);
    expect(res.status).toBe(403);
    expect(local.objects.size).toBe(0);
  });

  test('refuses another key than the one signed', async () => {
    const upload = storage.presignUpload(declared);
    const res = await put(upload.url.replace('/1.jpg', '/2.jpg'), jpeg(2048), upload.headers);
    expect(res.status).toBe(403);
    expect(local.objects.size).toBe(0);
  });

  test('refuses an expired URL and accepts up to its last second', async () => {
    const upload = storage.presignUpload(declared, { expiresInSeconds: 60 });
    expect(upload.expiresAt.toISOString()).toBe('2026-11-28T12:01:00.000Z');
    clock = new Date('2026-11-28T12:01:00Z');
    expect((await put(upload.url, jpeg(2048), upload.headers)).status).toBe(200);
    clock = new Date('2026-11-28T12:01:01Z');
    expect((await put(upload.url, jpeg(2048), upload.headers)).status).toBe(403);
  });

  test('accepts a key with spaces, plus signs and non-ASCII text', async () => {
    const key = 'u/a b+c/ü 😀.jpg';
    const upload = storage.presignUpload({ ...declared, key });
    expect((await put(upload.url, jpeg(2048), upload.headers)).status).toBe(200);
    expect(local.objects.has(`media-quarantine/${key}`)).toBe(true);
  });

  test('refuses a URL whose life was stretched or whose date was moved', async () => {
    const upload = storage.presignUpload(declared, { expiresInSeconds: 60 });
    const longer = new URL(upload.url);
    longer.searchParams.set('X-Amz-Expires', '604801');
    expect((await put(longer.toString(), jpeg(2048), upload.headers)).status).toBe(403);
    const scope = new URL(upload.url);
    scope.searchParams.set(
      'X-Amz-Credential',
      scope.searchParams.get('X-Amz-Credential')!.replace('/20261128/', '/20261127/'),
    );
    expect((await put(scope.toString(), jpeg(2048), upload.headers)).status).toBe(403);
    expect(local.objects.size).toBe(0);
  });

  test('refuses a URL dated in the future', async () => {
    const upload = storage.presignUpload(declared);
    clock = new Date('2026-11-28T11:00:00Z');
    expect((await put(upload.url, jpeg(2048), upload.headers)).status).toBe(403);
  });

  // P-1053 (TRX-829): a completed upload cannot be replaced through its URL. The stand-in refuses a
  // conditional PUT as R2 documents it (412); R2 itself is not reachable from the tests.
  test('P-1053: If-None-Match is signed into the URL and returned with the headers to send', () => {
    const upload = storage.presignUpload(declared);
    expect(upload.headers).toEqual({ 'Content-Type': 'image/jpeg', 'If-None-Match': '*' });
    expect(new URL(upload.url).searchParams.get('X-Amz-SignedHeaders')).toBe(
      'content-length;content-type;host;if-none-match',
    );
  });

  test('P-1053: a second PUT to a completed upload is refused (412) and the first file is kept', async () => {
    const upload = storage.presignUpload(declared);
    expect((await put(upload.url, jpeg(2048), upload.headers)).status).toBe(200);
    const swapped = new Uint8Array(2048).fill(0x41);
    const again = await put(upload.url, swapped, upload.headers);
    expect(again.status).toBe(412);
    expect(local.objects.get(`media-quarantine/${declared.key}`)?.body).toEqual(jpeg(2048));
  });

  test('P-1053: a PUT that leaves out If-None-Match fails the signature', async () => {
    const upload = storage.presignUpload(declared);
    const res = await put(upload.url, jpeg(2048), { 'Content-Type': declared.contentType });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('SignatureDoesNotMatch');
    expect(local.objects.size).toBe(0);
  });

  test('always targets quarantine, with the Recommendation life by default', () => {
    const upload = storage.presignUpload(declared);
    expect(new URL(upload.url).pathname).toBe(`/media-quarantine/${declared.key}`);
    expect(upload.method).toBe('PUT');
    expect(upload.bytes).toBe(2048);
    expect(upload.expiresAt.getTime() - clock.getTime()).toBe(DEFAULT_UPLOAD_URL_SECONDS * 1000);
  });
});

describe('presignUpload refuses a bad declaration before signing', () => {
  const problem = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return error instanceof ProblemError ? error.code : 'other';
    }
    return 'none';
  };

  test.each(['', 'image', 'IMAGE/JPEG', 'image/jpeg; charset=x', 'image/ jpeg', 'image/jpeg\n'])(
    'type %p is 415 unsupported_media_type',
    (contentType) => {
      expect(problem(() => storage.presignUpload({ ...declared, contentType }))).toBe(
        'unsupported_media_type',
      );
    },
  );

  test.each([0, -1, 1.5, Number.NaN, MAX_UPLOAD_BYTES + 1])(
    'size %p is 413 payload_too_large',
    (bytes) => {
      expect(problem(() => storage.presignUpload({ ...declared, bytes }))).toBe(
        'payload_too_large',
      );
    },
  );

  test('the schema maximum is allowed', () => {
    expect(storage.presignUpload({ ...declared, bytes: MAX_UPLOAD_BYTES }).bytes).toBe(
      MAX_UPLOAD_BYTES,
    );
  });

  test.each([
    '',
    '/a.jpg',
    'a//b.jpg',
    'a/../b.jpg',
    './a.jpg',
    'a\u0000.jpg',
    'a\\b.jpg',
    'a\ud800.jpg',
  ])('key %p is refused', (key) => {
    expect(() => storage.presignUpload({ ...declared, key })).toThrow('invalid object key');
  });

  test.each([0, -5, 1.5, 604_801])('a life of %p seconds is refused', (expiresInSeconds) => {
    expect(() => storage.presignUpload(declared, { expiresInSeconds })).toThrow(/presigned URL/);
  });
});

describe('presigned GET', () => {
  test('downloads the object for 5 minutes by default', async () => {
    local.seed('media-variants', 'v/1.webp', jpeg(10), 'image/webp');
    const download = storage.presignDownload({ bucket: 'variants', key: 'v/1.webp' });
    expect(download.expiresAt.getTime() - clock.getTime()).toBe(
      DEFAULT_DOWNLOAD_URL_SECONDS * 1000,
    );
    const res = await fetch(download.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect((await res.arrayBuffer()).byteLength).toBe(10);
  });

  test('a pinned response type is signed in: the URL answers, and a changed type is refused', async () => {
    local.seed('media-variants', 'v/2.jpg', jpeg(4), 'image/jpeg');
    const download = storage.presignDownload(
      { bucket: 'variants', key: 'v/2.jpg' },
      { expiresInSeconds: 60, responseContentType: 'image/jpeg' },
    );
    const url = new URL(download.url);
    expect(url.searchParams.get('response-content-type')).toBe('image/jpeg');
    expect((await fetch(url)).status).toBe(200);
    url.searchParams.set('response-content-type', 'text/html');
    expect((await fetch(url)).status).toBe(403);
  });

  test('P-0859: a pinned disposition is signed in beside the type; changing either is refused', async () => {
    local.seed('media-variants', 'v/cv.pdf', jpeg(4), 'application/pdf');
    const download = storage.presignDownload(
      { bucket: 'variants', key: 'v/cv.pdf' },
      {
        expiresInSeconds: 60,
        responseContentType: 'application/pdf',
        responseContentDisposition: 'attachment; filename="J-100001.pdf"',
      },
    );
    const url = new URL(download.url);
    expect(url.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="J-100001.pdf"',
    );
    expect((await fetch(url)).status).toBe(200);
    const inline = new URL(url);
    inline.searchParams.set('response-content-disposition', 'inline');
    expect((await fetch(inline)).status).toBe(403);
  });

  test('cannot be turned into an upload', async () => {
    const download = storage.presignDownload({ bucket: 'variants', key: 'v/1.webp' });
    expect((await put(download.url, jpeg(1), {})).status).toBe(403);
  });
});

describe('server-side calls', () => {
  test('head reads the real size and type, null when missing', async () => {
    local.seed('media-quarantine', 'a.jpg', jpeg(7), 'image/jpeg');
    expect(await storage.head({ bucket: 'quarantine', key: 'a.jpg' })).toMatchObject({
      bytes: 7,
      contentType: 'image/jpeg',
    });
    expect(await storage.head({ bucket: 'quarantine', key: 'none.jpg' })).toBeNull();
  });

  test('copy moves bytes between buckets without the API reading them', async () => {
    local.seed('media-quarantine', 'q/a b.jpg', jpeg(9), 'image/jpeg');
    await storage.copy(
      { bucket: 'quarantine', key: 'q/a b.jpg' },
      { bucket: 'originals', key: 'o/a b.jpg' },
    );
    expect(local.objects.get('media-originals/o/a b.jpg')?.body.byteLength).toBe(9);
  });

  test('copy of a missing object is not_found', async () => {
    await expect(
      storage.copy({ bucket: 'quarantine', key: 'gone' }, { bucket: 'originals', key: 'x' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  test('delete removes the object and a missing one is fine', async () => {
    local.seed('media-quarantine', 'd.jpg', jpeg(1), 'image/jpeg');
    await storage.delete({ bucket: 'quarantine', key: 'd.jpg' });
    expect(local.objects.size).toBe(0);
    await storage.delete({ bucket: 'quarantine', key: 'd.jpg' });
  });

  test('a refused call is provider_error and carries no secret', async () => {
    const wrong = createR2Storage({
      endpoint: local.endpoint,
      accessKeyId: local.credentials.accessKeyId,
      secretAccessKey: 'wrong-secret-value',
      buckets,
      now: () => clock,
    });
    const error = await wrong.head({ bucket: 'quarantine', key: 'a.jpg' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemError);
    if (!(error instanceof ProblemError)) return;
    expect(error.code).toBe('provider_error');
    expect(String(error.message)).not.toContain('wrong-secret-value');
  });

  test('a server-side call with a skewed clock is refused', async () => {
    const skewed = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      now: () => new Date(clock.getTime() - 16 * 60 * 1000),
    });
    await expect(skewed.head({ bucket: 'quarantine', key: 'a.jpg' })).rejects.toMatchObject({
      code: 'provider_error',
    });
  });

  test('head without a Content-Length is provider_error, never 0 bytes', async () => {
    const noLength = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      fetch: (async () =>
        new Response(null, {
          headers: { 'content-type': 'image/jpeg' },
        })) as unknown as typeof fetch,
    });
    await expect(noLength.head({ bucket: 'quarantine', key: 'a.jpg' })).rejects.toMatchObject({
      code: 'provider_error',
    });
  });

  test('a store that does not answer times out with provider_timeout', async () => {
    const hanging = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      timeoutMs: 20,
      fetch: (() => new Promise(() => {})) as unknown as typeof fetch,
    });
    await expect(hanging.head({ bucket: 'quarantine', key: 'a.jpg' })).rejects.toBeInstanceOf(
      OutboundTimeoutError,
    );
  });

  test('vendors.r2.timeout_ms is read on every call, so an admin change applies at once (P-0993)', async () => {
    // A store that answers after 60 ms: a 1000 ms timeout lets it through, a 20 ms one does not.
    const slow = (() =>
      new Promise((resolve) => {
        setTimeout(() => resolve(new Response(null, { status: 200 })), 60);
      })) as unknown as typeof fetch;
    let current = 1000;
    let reads = 0;
    const tuned = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      timeoutMs: () => {
        reads += 1;
        return Promise.resolve(current);
      },
      fetch: slow,
    });
    await tuned.delete({ bucket: 'quarantine', key: 'a.jpg' });
    current = 20;
    await expect(tuned.delete({ bucket: 'quarantine', key: 'a.jpg' })).rejects.toBeInstanceOf(
      OutboundTimeoutError,
    );
    expect(reads).toBe(2);
  });

  test('a bad key is refused before the timeout is read', () => {
    let reads = 0;
    const tuned = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      timeoutMs: () => {
        reads += 1;
        return Promise.resolve(1000);
      },
    });
    expect(() => tuned.head({ bucket: 'quarantine', key: '../a.jpg' })).toThrow();
    expect(reads).toBe(0);
  });
});

describe('digest (the integrity check on complete, GAP-MOD04-11)', () => {
  const sha = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');

  test('hashes the whole object through a signed GET and keeps its first 16 bytes', async () => {
    const body = new Uint8Array(300_000).map((_, i) => i % 251);
    local.seed('media-quarantine', 'h/1', body, 'image/jpeg');
    expect(
      await storage.digest({ bucket: 'quarantine', key: 'h/1' }, { maxBytes: 1_000_000 }),
    ).toEqual({ outcome: 'hashed', sha256: sha(body), bytes: 300_000, head: body.slice(0, 16) });
  });

  test('the head of an object shorter than 16 bytes, or sent in small chunks, is its real start', async () => {
    const short = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d]);
    local.seed('media-quarantine', 'h/short', short, 'application/pdf');
    const chunked = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      fetch: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              for (let i = 0; i < 20; i += 3) {
                controller.enqueue(Uint8Array.from({ length: 3 }, (_, j) => i + j));
              }
              controller.close();
            },
          }),
        )) as unknown as typeof fetch,
    });
    const seen = await chunked.digest({ bucket: 'quarantine', key: 'h/c' }, { maxBytes: 100 });
    expect({
      short: await storage.digest({ bucket: 'quarantine', key: 'h/short' }, { maxBytes: 100 }),
      chunked: seen.outcome === 'hashed' ? [...seen.head] : seen,
    }).toEqual({
      short: { outcome: 'hashed', sha256: sha(short), bytes: 5, head: short },
      chunked: Array.from({ length: 16 }, (_, i) => i),
    });
  });

  test('a missing object is missing; one over the ceiling is too_large', async () => {
    expect(await storage.digest({ bucket: 'quarantine', key: 'h/none' }, { maxBytes: 10 })).toEqual(
      { outcome: 'missing' },
    );
    local.seed('media-quarantine', 'h/2', jpeg(11), 'image/jpeg');
    expect(await storage.digest({ bucket: 'quarantine', key: 'h/2' }, { maxBytes: 10 })).toEqual({
      outcome: 'too_large',
    });
  });

  test('stops reading past the ceiling when the store sends no length', async () => {
    let pulled = 0;
    const endless = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      fetch: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => {
              pulled += 1;
              controller.enqueue(new Uint8Array(1024));
            },
          }),
        )) as unknown as typeof fetch,
    });
    expect(await endless.digest({ bucket: 'quarantine', key: 'h/3' }, { maxBytes: 4096 })).toEqual({
      outcome: 'too_large',
    });
    expect(pulled).toBeLessThan(10);
  });

  test('a refused GET is provider_error; a hanging one times out', async () => {
    const refused = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      fetch: (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch,
    });
    await expect(
      refused.digest({ bucket: 'quarantine', key: 'h/4' }, { maxBytes: 10 }),
    ).rejects.toMatchObject({ code: 'provider_error' });
    const hanging = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      digestTimeoutMs: 20,
      fetch: (() => new Promise(() => {})) as unknown as typeof fetch,
    });
    await expect(
      hanging.digest({ bucket: 'quarantine', key: 'h/5' }, { maxBytes: 10 }),
    ).rejects.toBeInstanceOf(OutboundTimeoutError);
  });

  test('vendors.r2.digest_timeout_ms is read on every digest (P-1005)', async () => {
    // A store that answers 404 after 60 ms: 1000 ms lets it through, 20 ms does not.
    const slow = (() =>
      new Promise((resolve) => {
        setTimeout(() => resolve(new Response(null, { status: 404 })), 60);
      })) as unknown as typeof fetch;
    let current = 1000;
    let reads = 0;
    const tuned = createR2Storage({
      endpoint: local.endpoint,
      ...local.credentials,
      buckets,
      digestTimeoutMs: () => {
        reads += 1;
        return Promise.resolve(current);
      },
      fetch: slow,
    });
    expect(await tuned.digest({ bucket: 'quarantine', key: 'h/6' }, { maxBytes: 10 })).toEqual({
      outcome: 'missing',
    });
    current = 20;
    await expect(
      tuned.digest({ bucket: 'quarantine', key: 'h/6' }, { maxBytes: 10 }),
    ).rejects.toBeInstanceOf(OutboundTimeoutError);
    expect(reads).toBe(2);
  });
});

describe('verifyUpload (the quarantine hand-off check on complete)', () => {
  test('passes an upload made through the presigned URL', async () => {
    const upload = storage.presignUpload(declared);
    await put(upload.url, jpeg(2048), upload.headers);
    expect(await verifyUpload(storage, declared)).toMatchObject({ ok: true });
  });

  test('reports a missing object', async () => {
    expect(await verifyUpload(storage, declared)).toEqual({ ok: false, reason: 'missing' });
  });

  // Seeded directly: an object that a store let through despite the signed headers.
  test('reports a size that differs from the declaration', async () => {
    local.seed('media-quarantine', declared.key, jpeg(4096), 'image/jpeg');
    expect(await verifyUpload(storage, declared)).toMatchObject({
      ok: false,
      reason: 'size_mismatch',
    });
  });

  test('reports a type that differs from the declaration', async () => {
    local.seed('media-quarantine', declared.key, jpeg(2048), 'text/html');
    expect(await verifyUpload(storage, declared)).toMatchObject({
      ok: false,
      reason: 'type_mismatch',
    });
  });
});

describe('r2ConfigFromEnv', () => {
  const env: R2Env = {
    R2_ACCOUNT_ID: 'example-account',
    R2_ENDPOINT: '',
    R2_ACCESS_KEY_ID: 'key-id-value',
    R2_SECRET_ACCESS_KEY: 'secret-value',
    R2_BUCKET_QUARANTINE: 'media-quarantine',
    R2_BUCKET_ORIGINALS: 'media-originals',
    R2_BUCKET_VARIANTS: 'media-variants',
    R2_BUCKET_EXPORTS: 'exports',
    R2_BUCKET_BACKUPS: 'backups',
  };

  test('derives the account endpoint and maps the five buckets', () => {
    const config = r2ConfigFromEnv(env);
    expect(config.endpoint).toBe('https://example-account.r2.cloudflarestorage.com');
    expect(config.buckets).toEqual(buckets);
  });

  test('prefers R2_ENDPOINT', () => {
    const config = r2ConfigFromEnv({ ...env, R2_ENDPOINT: 'https://other.example.com' });
    expect(config.endpoint).toBe('https://other.example.com');
  });

  test('names every missing setting and never a value', () => {
    const run = () =>
      r2ConfigFromEnv({
        ...env,
        R2_ACCOUNT_ID: '',
        R2_ACCESS_KEY_ID: '',
        R2_SECRET_ACCESS_KEY: '',
      });
    expect(run).toThrow(/R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY/);
    const error = (() => {
      try {
        r2ConfigFromEnv({ ...env, R2_SECRET_ACCESS_KEY: '' });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toContain('R2_SECRET_ACCESS_KEY');
    expect(error?.message).not.toContain('key-id-value');
    expect(error?.message).not.toContain('example-account');
  });
});

describe('clampDownloadSeconds (review of #975, P-0995)', () => {
  test('a value from storage.download_url_seconds is held to 60..300, whole seconds', () => {
    expect(clampDownloadSeconds(150)).toBe(150);
    expect(clampDownloadSeconds(150.9)).toBe(150);
    // The database does not enforce a key's bounds: a value set past them never outlives A01.
    expect(clampDownloadSeconds(3000)).toBe(300);
    expect(clampDownloadSeconds(5)).toBe(60);
    expect(clampDownloadSeconds(Number.NaN)).toBe(300);
  });
});
