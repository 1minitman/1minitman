import type { Environment, WebUploadPurpose } from '@1minitman/contracts';

// The limits of a website upload (MOD-14-API-06, P-0562; TRX-347; migration 0160, ruled by
// api-coordinator on 15 Dec 2026, GAP-MOD14-29) and the PDF rule (GAP-MOD04-43, GAP-MOD14-30).

/** `web_uploads.bytes` CHECK: no config value can raise the cap past it [SQL]. */
export const WEB_UPLOAD_BYTES_CEILING = 5_242_880;
/** The types `web_uploads.mime_type` CHECK allows: a config list can only narrow them [SQL]. */
export const WEB_UPLOAD_SCHEMA_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
] as const;
/** The URL life's seeded bounds (0160). */
export const URL_TTL_RANGE = { min: 60, max: 3600 } as const;

/**
 * No PDF sanitiser exists yet (GAP-MOD04-43): in production a PDF of safety evidence is refused,
 * as member evidence is (P-0503's `PDF_SANITISER_READY`). The two flags fold into one when P-0503
 * lands (GAP-MOD14-30); closing GAP-MOD04-43 sets it to true.
 */
export const WEB_PDF_SANITISER_READY = false;

export interface WebUploadLimits {
  maxBytes: number;
  urlTtlSeconds: number;
  mimeTypes: Record<WebUploadPurpose, string[]>;
}

const typeList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .filter((type): type is string => typeof type === 'string')
        .map((type) => type.trim().toLowerCase())
        .filter((type) => (WEB_UPLOAD_SCHEMA_TYPES as readonly string[]).includes(type))
    : [];

const whole = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback;

/**
 * The limits from the config values. A value that is not usable falls back to the seeded one
 * (sizes) or to nothing accepted (type lists), so a bad edit never widens what is taken.
 */
export const parseLimits = (values: {
  maxBytes: unknown;
  urlTtlSeconds: unknown;
  contactTypes: unknown;
  evidenceTypes: unknown;
  /** P-0859 (0260): a job application's CV. */
  cvTypes?: unknown;
  /** P-1179 (0343): a story share's photo; JPEG only until images are re-encoded (DEC-036). */
  storyPhotoTypes?: unknown;
}): WebUploadLimits => ({
  maxBytes: Math.min(whole(values.maxBytes, WEB_UPLOAD_BYTES_CEILING), WEB_UPLOAD_BYTES_CEILING),
  urlTtlSeconds: Math.min(
    URL_TTL_RANGE.max,
    Math.max(URL_TTL_RANGE.min, whole(values.urlTtlSeconds, 600)),
  ),
  mimeTypes: {
    contact_attachment: typeList(values.contactTypes),
    safety_evidence: typeList(values.evidenceTypes),
    cv: typeList(values.cvTypes),
    story_photo: typeList(values.storyPhotoTypes),
  },
});

/** Whether a PDF of safety evidence is refused here: in production, until the sanitiser exists. */
export const pdfRefused = (
  appEnv: Environment,
  purpose: WebUploadPurpose,
  mimeType: string,
  sanitiserReady: boolean = WEB_PDF_SANITISER_READY,
): boolean =>
  !sanitiserReady &&
  appEnv === 'production' &&
  purpose === 'safety_evidence' &&
  mimeType === 'application/pdf';

/** The public form whose pipeline guards an upload of each purpose. */
const FORM_OF = {
  contact_attachment: 'contact',
  // The safety report stays open in maintenance.
  safety_evidence: 'safety_report',
  // P-0859: a CV is the job application's.
  cv: 'careers_apply',
  // P-1179 (GAP-MOD15-30): a story photo is the story share's ([WEB W27]).
  story_photo: 'story_submission',
} as const satisfies Record<WebUploadPurpose, string>;

/** The form whose pipeline guards an upload (`FORM_OF`). */
export const formOf = (purpose: WebUploadPurpose): (typeof FORM_OF)[WebUploadPurpose] =>
  FORM_OF[purpose];
