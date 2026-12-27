import { BLURRED_FILE, PLACEHOLDER_BLURRED_JPEG } from './blur';
import {
  PHOTO_SIZES,
  type FaceMatcher,
  type MediaProviders,
  type Moderator,
  type Transcoder,
} from './ports';
import { appEnvFromProcess } from '../config/env';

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

/** `ICC_PROFILE\0`: the one APP2 segment kept (colour, no personal data). */
const ICC = Array.from('ICC_PROFILE\0', (c) => c.charCodeAt(0));
/** `JFIF\0`: the one APP0 kept. */
const JFIF = Array.from('JFIF\0', (c) => c.charCodeAt(0));

/**
 * Whether a segment before the image data is kept. P-1055 (TRX-831): every application segment
 * goes (APP1 EXIF, GPS and XMP; APP2 MPF, whose secondary images carry their own EXIF; APP3 to
 * APP13, IPTC among them; APP15) and comments (COM) too, except JFIF (APP0), the ICC colour
 * profile (APP2 `ICC_PROFILE`) and Adobe's colour transform (APP14), which a decoder needs. Every
 * other marker (tables, frame, restart interval) is image structure and kept.
 */
const keepSegment = (bytes: Uint8Array, at: number, marker: number, length: number): boolean => {
  if (marker === 0xfe) return false;
  if (marker < 0xe0 || marker > 0xef) return true;
  if (marker === 0xee) return true;
  // JFIF only, and only with no thumbnail (review of #1024: a JFXX APP0 carries one): the
  // identifier, then version, units and densities, then a 0 x 0 thumbnail and nothing after.
  if (marker === 0xe0) {
    return (
      length === 16 &&
      JFIF.every((b, i) => bytes[at + 4 + i] === b) &&
      bytes[at + 16] === 0 &&
      bytes[at + 17] === 0
    );
  }
  if (marker === 0xe2)
    return length - 2 >= ICC.length && ICC.every((b, i) => bytes[at + 4 + i] === b);
  return false;
};

/**
 * A JPEG without its metadata, ending at its first End of Image: anything after it (the MPF
 * secondary images, appended data) is dropped. The entropy-coded data of each scan is copied as
 * it is; a progressive JPEG's later tables and scans are read the same way. P-1055: bytes that are
 * not a well-formed JPEG give null, and the caller refuses them (before, they were passed on
 * unchanged, metadata and all).
 */
export const stripJpegMetadata = (bytes: Uint8Array): Uint8Array | null => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const out: number[] = [0xff, 0xd8];
  let at = 2;
  while (at + 2 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    // Fill bytes before a marker.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd9) {
      out.push(0xff, 0xd9);
      return Uint8Array.from(out);
    }
    if (at + 4 > bytes.length) return null;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2 || at + 2 + length > bytes.length) return null;
    if (marker === 0xda) {
      // Start of Scan: its header, then the entropy-coded data up to the next marker that is not
      // a stuffed 0xff00 or a restart (0xffd0 to 0xffd7).
      let end = at + 2 + length;
      while (end + 1 < bytes.length) {
        const next = bytes[end + 1]!;
        if (bytes[end] === 0xff && next !== 0x00 && (next < 0xd0 || next > 0xd7)) break;
        end += 1;
      }
      if (end + 1 >= bytes.length) return null;
      for (let i = at; i < end; i += 1) out.push(bytes[i]!);
      at = end;
      continue;
    }
    if (keepSegment(bytes, at, marker, length)) {
      for (let i = at; i < at + 2 + length; i += 1) out.push(bytes[i]!);
    }
    at += 2 + length;
  }
  return null;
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
      // A JPEG that cannot be read is never stored as if clean (P-1055).
      if (!clean) return Promise.reject(new Error('the upload is not a well-formed JPEG'));
      const extension = EXTENSIONS[mime] ?? 'bin';
      return Promise.resolve({
        renditions: [{ name: `original.${extension}`, mime, bytes: clean }],
        // P-1106: the placeholder cannot resize (no decoder in the repo), so a photo's named sizes
        // are the same cleaned bytes under each name; the sizes become real when the vendor lands
        // (GAP-MOD04-04, GAP-MOD04-15).
        sized:
          kind === 'photo'
            ? Object.fromEntries(
                PHOTO_SIZES.map((size) => [
                  size,
                  { name: `${size}.${extension}`, mime, bytes: clean },
                ]),
              )
            : null,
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
): MediaProviders => placeholderProviders(appEnvFromProcess(source));

/** The placeholder face matcher alone (P-0423's re-match), for the process's `APP_ENV`. */
export const placeholderFaceMatcherFromProcess = (
  source: Record<string, string | undefined> = process.env,
) => placeholderProvidersFromProcess(source).faceMatcher;
