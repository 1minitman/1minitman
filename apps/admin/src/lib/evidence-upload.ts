import { MEDIA_MAX_BYTES_CEILING, PRIVACY_EVIDENCE_MIME_TYPES } from '@1minitman/contracts';
import { ApiError } from './problem';

// A36's evidence upload (P-1479, TRX-1254; P-0759's flow): the file's SHA-256 is worked out in the
// browser, `POST …/evidence/upload-url` answers a presigned `PUT` to the quarantine bucket with the
// headers it was signed with, the file goes there directly, and `POST …/evidence/{id}/complete`
// has the API check it. The bucket's CORS rule (P-1480) allows this console's origin a `PUT` with
// `Content-Type` and `If-None-Match`; the console's CSP allows the R2 host for `connect-src`.

export type EvidenceMimeType = (typeof PRIVACY_EVIDENCE_MIME_TYPES)[number];

/** The widest file the contract takes. The API's own limit (`media.upload.*`) may be lower. */
export const EVIDENCE_MAX_BYTES = MEDIA_MAX_BYTES_CEILING;

const BY_EXTENSION: Record<string, EvidenceMimeType> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  pdf: 'application/pdf',
};

const isEvidenceType = (value: string): value is EvidenceMimeType =>
  (PRIVACY_EVIDENCE_MIME_TYPES as readonly string[]).includes(value);

/**
 * The type the upload declares: the browser's, when it is one evidence may be; else, when the
 * browser gives none (HEIC on most desktops), the file name's extension. The API checks the
 * file's own signature on complete, so a wrong name is refused there.
 */
export const evidenceTypeOf = (file: { type: string; name: string }) => {
  if (isEvidenceType(file.type)) return file.type;
  if (file.type !== '') return undefined;
  const extension = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : '';
  return BY_EXTENSION[extension];
};

/** Why a chosen file cannot be sent, before anything is asked of the API. */
export const evidenceFileProblem = (file: { type: string; name: string; size: number }) =>
  evidenceTypeOf(file) === undefined
    ? ('type' as const)
    : file.size < 1
      ? ('empty' as const)
      : file.size > EVIDENCE_MAX_BYTES
        ? ('too_large' as const)
        : undefined;

/** SHA-256 in 64 lower-case hex characters, as the upload request takes it. */
export const sha256Hex = async (data: BufferSource) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

/**
 * The headers the `PUT` sets. `Content-Length` is signed too, but a page may not set it: the
 * browser sends it from the body, which is the file whose size the URL was signed for.
 */
export const putHeaders = (headers: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-length'),
  );

/** The problem a failed `PUT` becomes: the console's own reason, with its own words. */
export const UPLOAD_FAILED = 'upload_failed';

/**
 * Sends the file to the presigned URL. 412 is a success: the URL only creates (`If-None-Match:
 * *`), so the file is already there from an earlier try whose answer was lost.
 */
export const putEvidence = async (
  upload: { url: string; headers: Record<string, string> },
  file: Blob,
  send: typeof fetch = fetch,
) => {
  let status = 0;
  try {
    const response = await send(upload.url, {
      method: 'PUT',
      headers: putHeaders(upload.headers),
      body: file,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (response.ok || response.status === 412) return;
    status = response.status;
  } catch {
    // No answer: offline, or refused by the browser (CORS or the CSP).
  }
  throw new ApiError({ status, reason: UPLOAD_FAILED, errors: [] });
};

/** The upload request's body. */
export interface EvidenceUploadBody {
  mime_type: EvidenceMimeType;
  bytes: number;
  sha256: string;
  reason: string;
}

/** The upload request's answer. */
export interface EvidenceUpload {
  evidence_id: string;
  url: string;
  headers: Record<string, string>;
  expires_at: string;
}
