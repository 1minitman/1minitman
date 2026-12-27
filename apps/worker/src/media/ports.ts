// The three providers behind `media.process` (MOD-04-WRK-01; MOD-04 plan §4.2). No provider is
// chosen yet (GAP-MOD04-04; the placeholders are GAP-MOD04-15): the placeholders in `placeholders.ts` stand in, off in production.

/**
 * The kinds `media.process` renders and moderates. The messaging kinds (P-0804; uploaded since
 * P-0803): `chat_image` as a photo without a face match or a blurred rendition, `voice_intro` and
 * `chat_voice` as a voice prompt (an Opus re-encode and the duration).
 */
export type ProcessedKind =
  'photo' | 'clip' | 'voice_prompt' | 'voice_intro' | 'chat_voice' | 'chat_image';

/**
 * What the transcoder cleans: the processed kinds, `evidence` (metadata stripped only; P-0503) and
 * `cms_image` (P-0857, TRX-631): a CMS library image or illustration, re-encoded into the website's
 * AVIF and WebP widths with its metadata stripped. No blurred rendition, face match or moderation.
 */
export type CleanedKind = ProcessedKind | 'evidence' | 'cms_image';

export interface Rendition {
  /** File name within the asset's folder in the variants bucket, e.g. `original.jpg`. */
  name: string;
  mime: string;
  bytes: Uint8Array;
}

/**
 * The named sizes of a profile photo (P-1106, TRX-880), stored as `variants.<name>` beside the
 * renditions. Provider rule: `avatar` is a 256 x 256 square crop, WebP, at most 20 KB; `card` is
 * 720 x 960 (3:4), AVIF or WebP, at most 80 KB (STD-03 §9.1); `full` is the full-size rendition
 * the photo has today. Photos only: a chat image, a clip or a voice recording has none.
 */
export const PHOTO_SIZES = ['avatar', 'card', 'full'] as const;
export type PhotoSize = (typeof PHOTO_SIZES)[number];

export interface TranscodeResult {
  /** The renditions to store; the first is the one the face matcher and moderator look at. */
  renditions: Rendition[];
  /** Measured duration of a clip or voice recording; null when not measured. */
  durationMs: number | null;
  /**
   * Photos only: the blurred rendition the likes list shows (P-0445, TRX-248). Provider rule: a
   * JPEG rendered from the photo scaled down to at most 32 px on its long side, then blurred, so
   * no feature survives. `media.process` refuses the attempt when it is missing, not a JPEG, or
   * larger. Clips and voice recordings leave it out.
   */
  blurred?: Rendition | null;
  /**
   * Photos only (P-1106): the named sizes of {@link PHOTO_SIZES}, each stored under
   * `variants.<size>` as well; `variants.review` stays the first rendition. Other kinds leave it out.
   */
  sized?: Partial<Record<PhotoSize, Rendition>> | null;
  /** A photo with a colour filter never becomes active ([SQL] CHECK). */
  colourFilterDetected: boolean;
  width: number | null;
  height: number | null;
}

/** Re-encodes an upload: strips EXIF and GPS, makes the renditions, measures durations. */
export interface Transcoder {
  process(input: { kind: CleanedKind; mime: string; bytes: Uint8Array }): Promise<TranscodeResult>;
}

export type FaceMatchResult = 'match' | 'no_match' | 'manual_review' | 'not_required';

/** Compares a photo or clip against the member's verified face (`face_templates`). */
export interface FaceMatcher {
  compare(input: {
    userId: string;
    kind: 'photo' | 'clip';
    rendition: Rendition;
  }): Promise<{ result: FaceMatchResult; score: number | null; faceCount: number | null }>;
}

export type ModerationResult = 'approved' | 'flagged' | 'rejected';

/** Image and content moderation (nudity, violence, text, QR; AI-generated score). */
export interface Moderator {
  review(input: { kind: ProcessedKind; rendition: Rendition }): Promise<{
    result: ModerationResult;
    labels: Record<string, unknown>;
    aiGeneratedScore: number | null;
  }>;
}

export interface MediaProviders {
  transcoder: Transcoder;
  faceMatcher: FaceMatcher;
  moderator: Moderator;
}
