import { createHash } from 'node:crypto';
import {
  canonicalRequest,
  SIGV4_ALGORITHM,
  signatureFor,
  sha256Hex,
  signaturesEqual,
  SIGV4_MAX_EXPIRES_SECONDS,
  UNSIGNED_PAYLOAD,
  type SigningCredentials,
} from '../sigv4';

/**
 * The local stand-in for R2, for tests only (MOD-00 plan tasks 12 and 17; 1MM-STD-01 section
 * 3.1: vendor adapters run against a local fake HTTP server, never a live vendor). A `Bun.serve`
 * on `127.0.0.1` that keeps objects in memory and speaks the slice of the S3 API the port and the
 * backup job use:
 * PUT (presigned or signed), PUT with `x-amz-copy-source`, HEAD, GET and DELETE, path style.
 *
 * It checks SigV4 the way an S3 store does: it rebuilds the canonical request from the headers
 * the caller actually sent, for every name in `SignedHeaders`, and refuses with 403 when the
 * signature differs or the URL has expired. That is what makes a presigned PUT with a different
 * `Content-Type` or `Content-Length` fail. A signed PUT whose body differs from its signed
 * SHA-256 is refused too. A PUT with `If-None-Match: *` is refused with 412 when an object exists
 * at the key, as S3 and R2 refuse a conditional write (P-1053). Signature arithmetic is shared with the signer, so it is checked
 * separately against Bun's presigner and the AWS example (`sigv4.test.ts`).
 */

export interface LocalObject {
  body: Uint8Array;
  contentType: string;
  etag: string;
  /** When it was written (the listing's `LastModified`); absent: the double's start time. */
  lastModified?: Date;
}

export interface LocalS3 {
  endpoint: string;
  credentials: Pick<SigningCredentials, 'accessKeyId' | 'secretAccessKey'>;
  /** `bucket/key` → object, to inspect or seed in tests. */
  objects: Map<string, LocalObject>;
  /**
   * Stores an object without any signature check (an upload a store failed to police), written at
   * `lastModified` (default now), so a test can age it.
   */
  seed(
    bucket: string,
    key: string,
    body: Uint8Array,
    contentType: string,
    lastModified?: Date,
  ): void;
  stop(): Promise<void>;
}

/** S3 refuses a request dated more than 15 minutes from its own clock. */
const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000;

const xmlError = (status: number, code: string) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code></Error>`, {
    status,
    headers: { 'content-type': 'application/xml' },
  });

/** XML character data: the five characters XML reserves are escaped. */
const xmlEscape = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

/** The largest page ListObjectsV2 returns, as in S3. */
const MAX_LIST_KEYS = 1000;

const etagOf = (body: Uint8Array) => `"${createHash('md5').update(body).digest('hex')}"`;

/** `/bucket/a/b.jpg` → `bucket/a/b.jpg`, decoded. */
const objectId = (pathname: string) =>
  pathname
    .slice(1)
    .split('/')
    .map((segment) => decodeURIComponent(segment))
    .join('/');

const parseAuthorization = (value: string) => {
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(
      value,
    );
  return match ? { credential: match[1]!, signedHeaders: match[2]!, signature: match[3]! } : null;
};

export const startLocalS3 = (
  options: { accessKeyId?: string; secretAccessKey?: string; now?: () => Date } = {},
): LocalS3 => {
  const accessKeyId = options.accessKeyId ?? 'local-access-key';
  const secretAccessKey = options.secretAccessKey ?? 'local-secret-key';
  const now = options.now ?? (() => new Date());
  const objects = new Map<string, LocalObject>();
  const started = now();

  /** `null` when the request is correctly signed and in date, else the refusal. */
  const refuse = (req: Request, url: URL): Response | null => {
    const query = Object.fromEntries(url.searchParams);
    const presigned = 'X-Amz-Signature' in query;
    const auth = presigned ? null : parseAuthorization(req.headers.get('authorization') ?? '');
    const credential = presigned ? query['X-Amz-Credential'] : auth?.credential;
    const signedHeaders = presigned ? query['X-Amz-SignedHeaders'] : auth?.signedHeaders;
    const given = presigned ? query['X-Amz-Signature'] : auth?.signature;
    const amzDate = presigned ? query['X-Amz-Date'] : req.headers.get('x-amz-date');
    if (!credential || !signedHeaders || !given || !amzDate) {
      return xmlError(403, 'AccessDenied');
    }
    if (presigned && query['X-Amz-Algorithm'] !== SIGV4_ALGORITHM) {
      return xmlError(403, 'AccessDenied');
    }
    const [key, scopeDate, region, service, terminator, ...rest] = credential.split('/');
    if (key !== accessKeyId) return xmlError(403, 'InvalidAccessKeyId');
    // The scope must be `<date of X-Amz-Date>/<region>/s3/aws4_request`, as S3 checks it.
    if (
      !region ||
      scopeDate !== amzDate.slice(0, 8) ||
      service !== 's3' ||
      terminator !== 'aws4_request' ||
      rest.length > 0
    ) {
      return xmlError(403, 'AuthorizationQueryParametersError');
    }
    // `host` is always signed.
    if (!signedHeaders.split(';').includes('host')) return xmlError(403, 'AccessDenied');

    const issued = Date.parse(
      amzDate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'),
    );
    if (!Number.isFinite(issued)) return xmlError(403, 'AccessDenied');
    const clock = now().getTime();
    if (presigned) {
      const expiresParam = query['X-Amz-Expires'] ?? '';
      const expires = Number(expiresParam);
      if (
        !/^\d+$/.test(expiresParam) ||
        expires < 1 ||
        expires > SIGV4_MAX_EXPIRES_SECONDS ||
        clock > issued + expires * 1000 ||
        issued > clock + MAX_CLOCK_SKEW_MS
      ) {
        return xmlError(403, 'AccessDenied');
      }
    } else if (Math.abs(clock - issued) > MAX_CLOCK_SKEW_MS) {
      return xmlError(403, 'RequestTimeTooSkewed');
    }

    const headers: Record<string, string> = {};
    for (const name of signedHeaders.split(';')) {
      const value = req.headers.get(name);
      // A signed header the caller did not send cannot match.
      if (value === null) return xmlError(403, 'SignatureDoesNotMatch');
      headers[name] = value;
    }
    const signedQuery = { ...query };
    delete signedQuery['X-Amz-Signature'];
    const { text } = canonicalRequest({
      method: req.method,
      path: url.pathname,
      query: signedQuery,
      headers,
      payloadHash: presigned
        ? UNSIGNED_PAYLOAD
        : (req.headers.get('x-amz-content-sha256') ?? UNSIGNED_PAYLOAD),
    });
    const expected = signatureFor({ accessKeyId, secretAccessKey, region }, amzDate, text);
    return signaturesEqual(expected, given) ? null : xmlError(403, 'SignatureDoesNotMatch');
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const refused = refuse(req, url);
      if (refused) return refused;
      // ListObjectsV2 on a bucket (path style): GET /{bucket}?list-type=2, keys in byte order; the
      // continuation token is the last key returned (opaque to callers, as in S3).
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const bucket = objectId(url.pathname);
        if (bucket.length === 0 || bucket.includes('/')) return xmlError(400, 'InvalidRequest');
        const prefix = url.searchParams.get('prefix') ?? '';
        const after = url.searchParams.get('continuation-token') ?? '';
        const max = Math.min(
          Number(url.searchParams.get('max-keys') ?? MAX_LIST_KEYS),
          MAX_LIST_KEYS,
        );
        const keys = [...objects.keys()]
          .filter((full) => full.startsWith(`${bucket}/`))
          .map((full) => full.slice(bucket.length + 1))
          .filter((key) => key.startsWith(prefix) && key > after)
          .sort();
        const page = keys.slice(0, max);
        const truncated = keys.length > page.length;
        const contents = page
          .map((key) => {
            const at = objects.get(`${bucket}/${key}`)?.lastModified ?? started;
            return `<Contents><Key>${xmlEscape(key)}</Key><LastModified>${at.toISOString()}</LastModified></Contents>`;
          })
          .join('');
        const next = truncated
          ? `<NextContinuationToken>${xmlEscape(page[page.length - 1]!)}</NextContinuationToken>`
          : '';
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${xmlEscape(bucket)}</Name>` +
            `<Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>` +
            `<IsTruncated>${truncated}</IsTruncated>${next}${contents}</ListBucketResult>`,
          { headers: { 'content-type': 'application/xml' } },
        );
      }
      const id = objectId(url.pathname);
      const stored = objects.get(id);

      switch (req.method) {
        case 'PUT': {
          const source = req.headers.get('x-amz-copy-source');
          if (source) {
            const from = objects.get(objectId(source));
            if (!from) return xmlError(404, 'NoSuchKey');
            objects.set(id, { ...from, lastModified: now() });
            return new Response(
              `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>${from.etag}</ETag></CopyObjectResult>`,
              { headers: { 'content-type': 'application/xml' } },
            );
          }
          // A create-only PUT (P-1053): S3 and R2 answer 412 when an object is there already.
          if (req.headers.get('if-none-match')?.trim() === '*' && stored) {
            return xmlError(412, 'PreconditionFailed');
          }
          const body = new Uint8Array(await req.arrayBuffer());
          // A signed body hash must match the body, as S3 checks it (UNSIGNED-PAYLOAD skips it).
          const declared = req.headers.get('x-amz-content-sha256') ?? UNSIGNED_PAYLOAD;
          if (declared !== UNSIGNED_PAYLOAD && declared !== sha256Hex(body)) {
            return xmlError(400, 'XAmzContentSHA256Mismatch');
          }
          const etag = etagOf(body);
          objects.set(id, {
            body,
            contentType: req.headers.get('content-type') ?? 'application/octet-stream',
            etag,
            lastModified: now(),
          });
          return new Response(null, { headers: { etag } });
        }
        case 'HEAD':
        case 'GET': {
          if (!stored) return xmlError(404, 'NoSuchKey');
          const headers = {
            'content-type': stored.contentType,
            'content-length': String(stored.body.byteLength),
            etag: stored.etag,
          };
          return new Response(req.method === 'GET' ? stored.body : null, { headers });
        }
        case 'DELETE':
          objects.delete(id);
          return new Response(null, { status: 204 });
        default:
          return xmlError(405, 'MethodNotAllowed');
      }
    },
  });

  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    credentials: { accessKeyId, secretAccessKey },
    objects,
    seed: (bucket, key, body, contentType, lastModified) => {
      objects.set(`${bucket}/${key}`, {
        body,
        contentType,
        etag: etagOf(body),
        lastModified: lastModified ?? now(),
      });
    },
    stop: () => server.stop(true),
  };
};
