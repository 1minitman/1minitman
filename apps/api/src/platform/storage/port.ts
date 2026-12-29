import { assertObjectKey } from '@1minitman/storage';
import { ProblemError } from '../errors';

/**
 * The storage port (MOD-00 plan section 4.1 behaviour 14, [TR §4.3], [TR §5.3], [TR §13.1]):
 * presigned PUT with type and size limits into `media-quarantine`, short-lived presigned GET,
 * server-side copy and delete. Every bucket is private; the app never holds cloud keys
 * [TR §5.3]. R2 is the adapter (`r2-storage.ts`); tests use the same adapter against the local
 * stand-in. The SigV4 signer, the key rules and the stand-in live in `@1minitman/storage`, shared
 * with the worker's backup job, so there is one signer.
 *
 * The port knows no media kinds, plans or per-kind type lists: those are the caller's
 * (`POST /v1/media/upload-url` in MOD-04, `/public/v1/uploads` in MOD-14), which pass the declared
 * type and size in and read their own limits from config.
 */

/** The five private buckets ([TR §4.3]; names from `.env.example`). */
export const BUCKETS = ['quarantine', 'originals', 'variants', 'exports', 'backups'] as const;
export type Bucket = (typeof BUCKETS)[number];

/** The largest object the schema stores: `media_assets.bytes <= 104857600` [SQL]. */
export const MAX_UPLOAD_BYTES = 104_857_600;

/**
 * **Recommendation** (GAP-MOD00-38): no source gives the life of an upload URL. Fifteen minutes
 * covers a 100 MB clip on a slow mobile link; callers pass their config value when one exists.
 */
export const DEFAULT_UPLOAD_URL_SECONDS = 900;
/** Short-lived download: at most 5 minutes for the console [ADM A01]. */
export const DEFAULT_DOWNLOAD_URL_SECONDS = 300;

/**
 * A download link's life from `storage.download_url_seconds`, held to the key's bounds, 60 to 300
 * (migration 0281): the database does not enforce a key's bounds, so a value outside them never
 * outlives [ADM A01]'s 5 minutes (review of #975, P-0995).
 */
export const clampDownloadSeconds = (value: number): number =>
  Number.isFinite(value)
    ? Math.min(DEFAULT_DOWNLOAD_URL_SECONDS, Math.max(60, Math.floor(value)))
    : DEFAULT_DOWNLOAD_URL_SECONDS;

/** `type/subtype`, lower case, no parameters: the form `media_assets.mime_type` checks [SQL]. */
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

export interface UploadDeclaration {
  /** The object key in `media-quarantine`; the caller chooses it (MOD-04 owns the layout). */
  key: string;
  /** The declared media type; the upload must send exactly this `Content-Type`. */
  contentType: string;
  /** The declared size in bytes; the upload must send exactly this `Content-Length`. */
  bytes: number;
}

export interface PresignedUpload {
  method: 'PUT';
  url: string;
  /**
   * Headers the uploader sends unchanged: `Content-Type`, and `If-None-Match: *` (P-1053), which is
   * signed so the store refuses a PUT once the object exists (412): a completed upload cannot be
   * replaced. `Content-Length` is signed too but is not listed: the HTTP client sets it from the
   * body (browsers refuse to let code set it), and a body of any other size fails the signature.
   */
  headers: Record<string, string>;
  bytes: number;
  expiresAt: Date;
}

export interface PresignedDownload {
  url: string;
  expiresAt: Date;
}

export interface StoredObject {
  bytes: number;
  contentType: string;
  etag: string;
}

export interface ObjectRef {
  bucket: Bucket;
  key: string;
}

/** How many leading bytes `digest` keeps, for a file-signature check (`head`). */
export const DIGEST_HEAD_BYTES = 16;

/**
 * What `digest` read: the SHA-256 (hex), the size of the whole object, and its first
 * `DIGEST_HEAD_BYTES` bytes (fewer when the object is shorter).
 */
export type ObjectDigest =
  | { outcome: 'hashed'; sha256: string; bytes: number; head: Uint8Array }
  | { outcome: 'missing' }
  /** The object is larger than the caller's ceiling; reading stopped there. */
  | { outcome: 'too_large' };

export interface ObjectStorage {
  /**
   * A URL that accepts one PUT of exactly the declared type and size into quarantine, and only
   * while no object is at the key (`If-None-Match: *`, signed; P-1053).
   */
  presignUpload(
    declaration: UploadDeclaration,
    options?: { expiresInSeconds?: number },
  ): PresignedUpload;
  /** A short-lived GET. */
  /**
   * A short-lived GET. `responseContentType` is signed into the URL (`response-content-type`), so
   * the store answers with exactly that type and the URL cannot be changed to ask for another.
   */
  presignDownload(
    ref: ObjectRef,
    options?: {
      expiresInSeconds?: number;
      responseContentType?: string;
      /**
       * P-0859: signed as `response-content-disposition`, so a document is saved, never shown in
       * the browser (`attachment; filename="…"`).
       */
      responseContentDisposition?: string;
    },
  ): PresignedDownload;
  /** The object's real size and type, or `null` when there is none. */
  head(ref: ObjectRef): Promise<StoredObject | null>;
  /**
   * Streams the object through SHA-256 with a signed GET, never holding it whole, and stops past
   * `maxBytes`. The integrity check of `POST /v1/media/{id}/complete` (GAP-MOD04-11).
   */
  digest(ref: ObjectRef, options: { maxBytes: number }): Promise<ObjectDigest>;
  /** Server-side copy (quarantine → originals, ...); the bytes never pass through the API. */
  copy(from: ObjectRef, to: ObjectRef): Promise<void>;
  /** Deletes the object; deleting a missing object succeeds. */
  delete(ref: ObjectRef): Promise<void>;
}

export { assertObjectKey };

export const assertExpiry = (seconds: number, max: number) => {
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > max) {
    throw new Error(`presigned URL life must be a whole number of seconds from 1 to ${max}`);
  }
};

/**
 * Checks a declaration before anything is signed: a well-formed lower-case media type
 * (415 `unsupported_media_type`) and a whole size from 1 byte to `MAX_UPLOAD_BYTES`
 * (413 `payload_too_large`). The caller's own allow-list and plan caps come first.
 */
export const assertUploadDeclaration = (declaration: UploadDeclaration) => {
  assertObjectKey(declaration.key);
  if (!MIME_TYPE.test(declaration.contentType)) {
    throw new ProblemError('unsupported_media_type', { detail: 'declared type is not valid' });
  }
  if (
    !Number.isInteger(declaration.bytes) ||
    declaration.bytes <= 0 ||
    declaration.bytes > MAX_UPLOAD_BYTES
  ) {
    throw new ProblemError('payload_too_large', {
      detail: `declared size must be 1 to ${MAX_UPLOAD_BYTES} bytes`,
      limit: MAX_UPLOAD_BYTES,
    });
  }
};

export type UploadCheck =
  | { ok: true; object: StoredObject }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'size_mismatch' | 'type_mismatch'; object: StoredObject };

/**
 * The quarantine hand-off check, run on `complete` before the media job starts: the object that
 * arrived must have the declared size and type. The signed headers already make the store refuse
 * any other upload; this second check holds even if a store ignored them, and it is the one the
 * caller acts on (delete the object, refuse the completion). It reads metadata only; the
 * magic-byte check against the content is `media.process`'s (MOD-04-WRK-01).
 */
export const verifyUpload = async (
  storage: Pick<ObjectStorage, 'head'>,
  declaration: UploadDeclaration,
): Promise<UploadCheck> => {
  const object = await storage.head({ bucket: 'quarantine', key: declaration.key });
  if (!object) return { ok: false, reason: 'missing' };
  if (object.bytes !== declaration.bytes) return { ok: false, reason: 'size_mismatch', object };
  if (object.contentType.trim().toLowerCase() !== declaration.contentType) {
    return { ok: false, reason: 'type_mismatch', object };
  }
  return { ok: true, object };
};
