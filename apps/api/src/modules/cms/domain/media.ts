import { contentIssue, type ContentIssue } from './content';

// The A28 media library's rules (MOD-15-API-05, P-0769; TRX-544; plan rules 6 and 15; coordinator
// rulings of 22 Dec 2026), pure: the per-kind upload limits from `cms.media.*`, the kinds refused
// until the media job checks them, rule 6 on an item as a whole, and the key the API makes.

export const CMS_MEDIA_KINDS = [
  'image',
  'illustration',
  'svg',
  'video',
  'document',
  'font',
  'zip',
] as const;
export type CmsMediaKind = (typeof CMS_MEDIA_KINDS)[number];

/**
 * GAP-MOD15-27: SVG can carry script, and font and zip files have no signature check, so each is
 * refused at upload (415) until `cms.media.process` sanitises or signature-checks them.
 */
export const REFUSED_MEDIA_KINDS: ReadonlySet<string> = new Set(['svg', 'font', 'zip']);

/** The kinds rule 6 asks alt text (or the decorative flag) of. */
const VISUAL_KINDS: ReadonlySet<string> = new Set(['image', 'illustration', 'svg']);

export interface CmsKindLimits {
  mimeTypes: readonly string[];
  maxBytes: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * One kind's entry of `cms.media.mime_types` and `cms.media.max_bytes`: lower-case types and a
 * whole positive size. Null when the kind has no entry, or either value is not of its shape (the
 * kind is then refused, or the keys are unset: 503).
 */
export const cmsKindLimits = (
  mimeTypes: unknown,
  maxBytes: unknown,
  kind: string,
): CmsKindLimits | null => {
  if (!isRecord(mimeTypes) || !isRecord(maxBytes)) return null;
  const types = mimeTypes[kind];
  const bytes = maxBytes[kind];
  if (
    !Array.isArray(types) ||
    types.length === 0 ||
    !types.every((t) => typeof t === 'string' && t === t.trim().toLowerCase() && t.length > 0) ||
    typeof bytes !== 'number' ||
    !Number.isInteger(bytes) ||
    bytes <= 0
  ) {
    return null;
  }
  return { mimeTypes: types as string[], maxBytes: bytes };
};

/** The fields rule 6 reads, as they stand after a create or an edit. */
export interface MediaRule6 {
  kind: string;
  alt_text_key: string | null;
  decorative: boolean;
  licence: string;
  licence_url: string | null;
  licence_ref: string | null;
  consent_ref: string | null;
  model_release_ref: string | null;
  is_real_member_or_model: boolean;
}

/**
 * Rule 6 [WEB §6.4-4] on the item as a whole, as the table's CHECKs hold it, with the field each
 * refusal is about: alt text unless decorative (visual kinds), a licence URL or reference, a
 * consent reference for an identifiable real person, a release reference for a model-release
 * licence. A model under another licence is GAP-MOD15-28 (no check yet).
 */
export const mediaIssues = (item: MediaRule6): ContentIssue[] => {
  const issues: ContentIssue[] = [];
  if (VISUAL_KINDS.has(item.kind) && !item.decorative && !item.alt_text_key) {
    issues.push(contentIssue('alt_text_key', 'media_alt', 'Alt text, or marked decorative'));
  }
  if (!item.licence_url && !item.licence_ref) {
    issues.push(
      contentIssue('licence_ref', 'required', 'A licence URL or a licence reference (rule 6)'),
    );
  }
  if (item.is_real_member_or_model && !item.consent_ref) {
    issues.push(
      contentIssue('consent_ref', 'media_consent', 'A real person needs a consent reference'),
    );
  }
  if (item.licence === 'model_release' && !item.model_release_ref) {
    issues.push(
      contentIssue(
        'model_release_ref',
        'required',
        'A model-release licence needs the release reference',
      ),
    );
  }
  return issues;
};

/** Rule 15: every library key is the API's own, `cms/{id}/{name}`; never a member's (`u/`). */
export const cmsMediaKey = (id: string, fileName: string): string => `cms/${id}/${fileName}`;
