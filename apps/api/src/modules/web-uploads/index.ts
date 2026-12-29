// Website uploads (MOD-14-API-06, P-0562; TRX-347): presigned PUTs into quarantine for the files a
// contact form or a safety report attaches; scanned by MOD-14-WRK-01 before any use (rule 20).
export {
  formOf,
  parseLimits,
  pdfRefused,
  URL_TTL_RANGE,
  WEB_PDF_SANITISER_READY,
  WEB_UPLOAD_BYTES_CEILING,
} from './domain/limits';
export type { WebUploadLimits } from './domain/limits';
export { mountUploadRoute } from './http/upload-route';
export type { UploadRouteDeps } from './http/upload-route';
export { postgresWebUploadStore } from './infrastructure/web-upload-store';
export type { WebUploadStore } from './infrastructure/web-upload-store';

/** The config keys of migration 0160. */
export const WEB_UPLOAD_KEYS = {
  maxBytes: 'web_uploads.max_bytes',
  urlTtlSeconds: 'web_uploads.url_ttl_seconds',
  contactTypes: 'web_uploads.mime_types.contact_attachment',
  evidenceTypes: 'web_uploads.mime_types.safety_evidence',
  /** P-0859 (migration 0260). */
  cvTypes: 'web_uploads.mime_types.cv',
  /** P-1179 (migration 0343): `image/jpeg` only until images are re-encoded (DEC-036). */
  storyPhotoTypes: 'web_uploads.mime_types.story_photo',
} as const;
