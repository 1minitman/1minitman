import { BLURRED_FILE, PLACEHOLDER_BLURRED_JPEG } from './blur';
import type { FaceMatcher, MediaProviders, Moderator, Transcoder } from './ports';

/*
 * PLACEHOLDER providers (GAP-MOD04-15, PLACEHOLDER; the owner's choice is GAP-MOD04-04): deterministic stand-ins until the
 * owner picks the transcoding, face-matching and moderation providers. They never run in
 * production: every call there throws, so the job fails and the asset stays waiting, unchanged.
 * Outside production a JPEG loses its metadata (EXIF, GPS, XMP, IPTC) for real; everything else is
 * passed through, every face matches and every upload is approved.
 */

export class PlaceholderProviderError extends Error {
  override readonly name = 'PlaceholderProviderError';
  constructor() {
    super('media providers are placeholders and do not run in production (GAP-MOD04-04)');
  }
}

/** JPEG segments that carry metadata: APP1 (EXIF, XMP), APP2 (ICC is kept), APP13 (IPTC). */
const METADATA_MARKERS = new Set([0xe1, 0xed]);

/**
 * A JPEG without its metadata segments (APP1: EXIF and GPS, XMP; APP13: IPTC). Bytes that are not a
 * well-formed JPEG header are returned unchanged. The image data after Start of Scan is copied as
 * it is.
 */
export const stripJpegMetadata = (bytes: Uint8Array): Uint8Array => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return bytes;
  const out: number[] = [0xff, 0xd8];
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return bytes;
    const marker = bytes[at + 1]!;
    // Start of Scan: the rest is entropy-coded data, copied whole.
    if (marker === 0xda) {
      for (let i = at; i < bytes.length; i += 1) out.push(bytes[i]!);
      return Uint8Array.from(out);
    }
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2 || at + 2 + length > bytes.length) return bytes;
    if (!METADATA_MARKERS.has(marker)) {
      for (let i = at; i < at + 2 + length; i += 1) out.push(bytes[i]!);
    }
    at += 2 + length;
  }
  return bytes;
};

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  // Evidence only (0111); the real transcoder must sanitise a PDF first (GAP-MOD04-43).
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
};

export const placeholderProviders = (appEnv: string): MediaProviders => {
  const guard = () => {
    if (appEnv === 'production') throw new PlaceholderProviderError();
  };
  const transcoder: Transcoder = {
    process: ({ kind, mime, bytes }) => {
      guard();
      const clean = mime === 'image/jpeg' ? stripJpegMetadata(bytes) : bytes;
      return Promise.resolve({
        renditions: [{ name: `original.${EXTENSIONS[mime] ?? 'bin'}`, mime, bytes: clean }],
        // A fixed grey square, never derived from the upload.
        blurred:
          kind === 'photo'
            ? { name: BLURRED_FILE, mime: 'image/jpeg', bytes: PLACEHOLDER_BLURRED_JPEG }
            : null,
        // Not measured: a real transcoder measures clips and recordings (rule 13).
        durationMs: null,
        colourFilterDetected: false,
        width: null,
        height: null,
      });
    },
  };
  const faceMatcher: FaceMatcher = {
    compare: () => {
      guard();
      return Promise.resolve({ result: 'match', score: null, faceCount: null });
    },
  };
  const moderator: Moderator = {
    review: () => {
      guard();
      return Promise.resolve({ result: 'approved', labels: {}, aiGeneratedScore: null });
    },
  };
  return { transcoder, faceMatcher, moderator };
};

/** The placeholders for the process's `APP_ENV`, read when a job runs. */
export const placeholderProvidersFromProcess = (
  source: Record<string, string | undefined> = process.env,
): MediaProviders => placeholderProviders(source.APP_ENV ?? 'local');

/** The placeholder face matcher alone (P-0423's re-match), for the process's `APP_ENV`. */
export const placeholderFaceMatcherFromProcess = (
  source: Record<string, string | undefined> = process.env,
) => placeholderProvidersFromProcess(source).faceMatcher;
