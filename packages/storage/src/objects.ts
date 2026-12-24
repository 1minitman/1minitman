import { assertObjectKey, trimTrailingSlashes } from './keys';
import { objectPath, signRequest, uriEncode, type SigningCredentials } from './sigv4';

/**
 * Server-side object calls signed in the `Authorization` header, for callers that hold the bytes
 * themselves (the worker's backup job). The API's storage port keeps its own HTTP-facing adapter
 * (`apps/api/src/platform/storage/r2-storage.ts`) on the same signer. Errors carry the operation
 * and the status only, never a URL, a header or a credential.
 */

export interface ObjectTarget {
  /** `https://<account-id>.r2.cloudflarestorage.com`, or the local stand-in's address. */
  endpoint: string;
  credentials: SigningCredentials;
  /** The real bucket name. */
  bucket: string;
  /** Injected for tests. */
  now?: () => Date;
  fetch?: typeof fetch;
}

/** The largest single PUT R2 accepts (5 GiB less 5 MiB); larger objects need a multipart upload. */
export const MAX_SINGLE_PUT_BYTES = 5 * 1024 ** 3 - 5 * 1024 ** 2;

export class ObjectStoreError extends Error {
  override readonly name = 'ObjectStoreError';
  constructor(
    readonly operation: 'head' | 'get' | 'put' | 'delete' | 'list',
    readonly status: number,
  ) {
    super(`object store ${operation} answered ${status}`);
  }
}

const urlOf = (target: ObjectTarget, key: string) => {
  assertObjectKey(key);
  return new URL(objectPath(target.bucket, key), `${trimTrailingSlashes(target.endpoint)}/`);
};

/** The object's size and ETag, or `null` when there is none. */
export const headObject = async (
  target: ObjectTarget,
  key: string,
  options: { signal?: AbortSignal } = {},
): Promise<{ bytes: number; etag: string } | null> => {
  const url = urlOf(target, key);
  const headers = signRequest(target.credentials, {
    method: 'HEAD',
    url,
    now: (target.now ?? (() => new Date()))(),
  });
  const res = await (target.fetch ?? fetch)(url, {
    method: 'HEAD',
    headers,
    signal: options.signal,
  });
  if (res.status === 404) return null;
  const length = res.headers.get('content-length') ?? '';
  if (!res.ok || !/^\d+$/.test(length)) throw new ObjectStoreError('head', res.status);
  return { bytes: Number(length), etag: res.headers.get('etag') ?? '' };
};

/**
 * The object's text (UTF-8), or `null` when there is none: for small objects a caller reads
 * whole, such as a translation snapshot. Any other answer is an `ObjectStoreError`.
 */
export const getObjectText = async (
  target: ObjectTarget,
  key: string,
  options: { signal?: AbortSignal } = {},
): Promise<string | null> => {
  const url = urlOf(target, key);
  const headers = signRequest(target.credentials, {
    method: 'GET',
    url,
    now: (target.now ?? (() => new Date()))(),
  });
  const res = await (target.fetch ?? fetch)(url, {
    method: 'GET',
    headers,
    signal: options.signal,
  });
  // Read the answer either way, so the connection is released.
  const text = await res.text();
  if (res.status === 404) return null;
  if (!res.ok) throw new ObjectStoreError('get', res.status);
  return text;
};

/**
 * The object's bytes, or `null` when there is none: for objects a caller processes whole, such
 * as an uploaded photo (MOD-04-WRK-01). Any other answer is an `ObjectStoreError`.
 */
export const getObjectBytes = async (
  target: ObjectTarget,
  key: string,
  options: { signal?: AbortSignal } = {},
): Promise<Uint8Array | null> => {
  const url = urlOf(target, key);
  const headers = signRequest(target.credentials, {
    method: 'GET',
    url,
    now: (target.now ?? (() => new Date()))(),
  });
  const res = await (target.fetch ?? fetch)(url, {
    method: 'GET',
    headers,
    signal: options.signal,
  });
  // Read the answer either way, so the connection is released.
  const body = new Uint8Array(await res.arrayBuffer());
  if (res.status === 404) return null;
  if (!res.ok) throw new ObjectStoreError('get', res.status);
  return body;
};

export interface PutBody {
  /** Streamed from disk by `fetch`; never read into memory here. */
  file: Blob;
  /** Hex SHA-256 of the file, computed while it was written. Signed, so the store checks it. */
  sha256: string;
  contentType: string;
}

/** Deletes the object; deleting one that is not there succeeds, as in S3 and R2. */
export const deleteObject = async (
  target: ObjectTarget,
  key: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> => {
  const url = urlOf(target, key);
  const headers = signRequest(target.credentials, {
    method: 'DELETE',
    url,
    now: (target.now ?? (() => new Date()))(),
  });
  const res = await (target.fetch ?? fetch)(url, {
    method: 'DELETE',
    headers,
    signal: options.signal,
  });
  // Drain the answer so the connection is released.
  await res.text();
  if (!res.ok && res.status !== 404) throw new ObjectStoreError('delete', res.status);
};

/** One signed PUT of a file, streamed. The store refuses it when the body's hash differs. */
export const putObject = async (
  target: ObjectTarget,
  key: string,
  body: PutBody,
  options: { signal?: AbortSignal } = {},
): Promise<{ etag: string }> => {
  if (!/^[0-9a-f]{64}$/.test(body.sha256)) throw new Error('sha256 must be 64 hex characters');
  if (body.file.size > MAX_SINGLE_PUT_BYTES) {
    throw new Error(`object of ${body.file.size} bytes is above the single-PUT limit`);
  }
  const url = urlOf(target, key);
  const headers = signRequest(target.credentials, {
    method: 'PUT',
    url,
    headers: { 'content-type': body.contentType },
    payloadHash: body.sha256,
    now: (target.now ?? (() => new Date()))(),
  });
  const res = await (target.fetch ?? fetch)(url, {
    method: 'PUT',
    headers: { ...headers, 'content-length': String(body.file.size) },
    body: body.file,
    signal: options.signal,
  });
  // Drain the answer so the connection is released; S3 error documents are small.
  const text = await res.text();
  if (!res.ok || text.includes('<Error>')) throw new ObjectStoreError('put', res.status);
  return { etag: res.headers.get('etag') ?? '' };
};

/** One object of a listing: its key and when it was last written. */
export interface ListedObject {
  key: string;
  lastModified: Date;
}

export interface ObjectPage {
  objects: ListedObject[];
  /** Pass back as `continuationToken` for the next page; null on the last one. */
  nextToken: string | null;
}

/** The text of every `<tag>…</tag>` inside `xml`, in order. indexOf only: no regex (CodeQL ReDoS). */
const tagTexts = (xml: string, tag: string): string[] => {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const found: string[] = [];
  let from = 0;
  for (;;) {
    const start = xml.indexOf(open, from);
    if (start < 0) return found;
    const end = xml.indexOf(close, start + open.length);
    if (end < 0) return found;
    found.push(xml.slice(start + open.length, end));
    from = end + close.length;
  }
};

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** XML character data to text: the five named entities and numeric references. */
export const xmlText = (raw: string): string => {
  let out = '';
  let from = 0;
  for (;;) {
    const amp = raw.indexOf('&', from);
    if (amp < 0) return out + raw.slice(from);
    const semi = raw.indexOf(';', amp + 1);
    if (semi < 0) return out + raw.slice(from);
    const name = raw.slice(amp + 1, semi);
    let decoded: string | undefined = ENTITIES[name];
    if (decoded === undefined && name.startsWith('#')) {
      const hex = name.startsWith('#x') || name.startsWith('#X');
      const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff)
        decoded = String.fromCodePoint(code);
    }
    out += raw.slice(from, amp) + (decoded ?? raw.slice(amp, semi + 1));
    from = semi + 1;
  }
};

/**
 * One page of the bucket's objects under `prefix` (S3 ListObjectsV2, signed in the header). R2 grants
 * it to an "Object Read" or "Object Read & Write" token on the bucket. Keys come back decoded.
 */
export const listObjects = async (
  target: ObjectTarget,
  input: { prefix: string; continuationToken?: string; maxKeys?: number },
  options: { signal?: AbortSignal } = {},
): Promise<ObjectPage> => {
  const url = new URL(`/${uriEncode(target.bucket)}`, `${trimTrailingSlashes(target.endpoint)}/`);
  url.searchParams.set('list-type', '2');
  url.searchParams.set('prefix', input.prefix);
  if (input.maxKeys !== undefined) url.searchParams.set('max-keys', String(input.maxKeys));
  if (input.continuationToken) url.searchParams.set('continuation-token', input.continuationToken);
  const headers = signRequest(target.credentials, {
    method: 'GET',
    url,
    now: (target.now ?? (() => new Date()))(),
  });
  const res = await (target.fetch ?? fetch)(url, {
    method: 'GET',
    headers,
    signal: options.signal,
  });
  const xml = await res.text();
  if (!res.ok) throw new ObjectStoreError('list', res.status);
  const objects = tagTexts(xml, 'Contents').flatMap((entry) => {
    const [key] = tagTexts(entry, 'Key');
    const [modified] = tagTexts(entry, 'LastModified');
    if (key === undefined || modified === undefined) return [];
    const lastModified = new Date(xmlText(modified));
    return Number.isNaN(lastModified.getTime()) ? [] : [{ key: xmlText(key), lastModified }];
  });
  const truncated = tagTexts(xml, 'IsTruncated')[0] === 'true';
  const [token] = tagTexts(xml, 'NextContinuationToken');
  return { objects, nextToken: truncated && token ? xmlText(token) : null };
};
