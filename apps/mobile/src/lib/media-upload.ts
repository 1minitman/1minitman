import type { MediaAssetStateSchema, MediaUploadSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { AppError, clientError } from './errors';

/**
 * The member app's upload client (MOD-04-MOB-02b, P-0669), for PM2's photos and clips: prepare
 * the file, check it against the public limits, hash it, ask for an upload URL, `PUT` the bytes
 * to it, and finish the upload. Every side effect is a port, so the pipeline runs in tests
 * without a device; the picker and the re-encode are in media-picker.ts (P-0668).
 *
 * Client policy (coordinator, 18 Dec 2026): a photo's long edge is at most 2048 px, re-encoded
 * as JPEG at 0.85, which turns HEIC into JPEG and drops EXIF. Every photo is re-encoded, not only
 * a large one, and the metadata segments of what the encoder wrote are cut out before it is
 * hashed and sent (P-0668: no EXIF, no location). A clip is sent as picked, at most 30 s (the `media_assets` check).
 *
 * Retry and resume: a failed `PUT` or finish, or no connection, is tried again after 1, 2, 4 and
 * 8 seconds, waiting for the connection first, when its retry class is `backoff` (no
 * connection, a timeout, a 5xx). An expired URL is asked for again (the same file's hash keeps
 * the same asset), and a `PUT` the store refuses with 403 (a device clock behind the expiry) gets
 * one fresh URL. An upload whose stored bytes do not match (409 `upload_mismatch`) is sent once
 * more. The size declared and checked is the bytes as read. Any other refusal is final: the member acts on it (1MM-STD-13 §6.1: by reason and retry
 * class, never by status).
 * Foreground only: uploading in the background stays RES-01's spike.
 */

/**
 * A profile photo or clip (PM1), or `evidence`: a report's screenshot (H3, P-0749, TRX-526). Evidence
 * is an image like a photo, so it is re-encoded and its metadata cut the same way, but it takes no
 * slot and its limits are optional in config (no entry: the API answers 503, so it is not offered).
 * The messaging kinds (P-0803; mobile P-0817): `chat_image`, an image in a chat message, handled
 * like a photo; `chat_voice` and `voice_intro`, voice notes in a chat and in the 1-Minute Intro,
 * sent as recorded. Each has its own optional limits entry.
 */
export type UploadKind =
  'photo' | 'clip' | 'evidence' | 'voice_prompt' | 'chat_image' | 'chat_voice' | 'voice_intro';

/** The kinds whose limits are optional: kept only when both their config entries are valid. */
const OPTIONAL_KINDS = [
  'evidence',
  'voice_prompt',
  'chat_image',
  'chat_voice',
  'voice_intro',
] as const;
type OptionalKind = (typeof OPTIONAL_KINDS)[number];

/**
 * A voice prompt answer (PM8, P-0800) is recorded on the device and sent as recorded (AAC in
 * MPEG-4, `audio/mp4`), no longer than the schema's 20 s whatever config says.
 */
export const VOICE_SCHEMA_MAX_MS = 20_000;

/** Kinds that are images: always re-encoded to JPEG and sent with no metadata segment. */
export const isImageKind = (kind: UploadKind): kind is 'photo' | 'evidence' | 'chat_image' =>
  kind === 'photo' || kind === 'evidence' || kind === 'chat_image';

/** Kinds sent as recorded or picked, never re-encoded on the device. */
export const isPassThroughKind = (kind: UploadKind) =>
  kind === 'clip' || kind === 'voice_prompt' || kind === 'chat_voice' || kind === 'voice_intro';
export type MediaUpload = z.infer<typeof MediaUploadSchema>;
export type MediaAssetState = z.infer<typeof MediaAssetStateSchema>;

/** A file the member picked, as the picker describes it. */
export interface PickedFile {
  uri: string;
  kind: UploadKind;
  mimeType: string;
  width?: number;
  height?: number;
  durationMs?: number;
}

/** A file ready to send: what is declared to the API, and where the bytes are. */
export interface PreparedFile {
  uri: string;
  kind: UploadKind;
  mimeType: string;
  bytes: number;
  durationMs?: number;
}

/** The resize a photo gets before it is sent (the client policy above). */
export const PHOTO_LONG_EDGE = 2048;
export const PHOTO_QUALITY = 0.85;
/** `media_assets`: a clip is at most 30 s. */
export const CLIP_MAX_MS = 30_000;

export interface PhotoResize {
  /** The new size, or null when the photo is small enough already. */
  resize: { width: number } | { height: number } | null;
  format: 'jpeg';
  compress: number;
}

/** How a photo is resized: its long edge to 2048 px at most, always re-encoded as JPEG. */
export const photoResize = (width?: number, height?: number): PhotoResize => {
  const long = Math.max(width ?? 0, height ?? 0);
  const resize =
    long <= PHOTO_LONG_EDGE
      ? null
      : (width ?? 0) >= (height ?? 0)
        ? { width: PHOTO_LONG_EDGE }
        : { height: PHOTO_LONG_EDGE };
  return { resize, format: 'jpeg', compress: PHOTO_QUALITY };
};

/** The public limits PM2 checks before asking (`media.upload.mime_types`, `media.upload.max_bytes`). */
export interface UploadLimits {
  mimeTypes: Record<'photo' | 'clip', readonly string[]> &
    Partial<Record<OptionalKind, readonly string[]>>;
  maxBytes: Record<'photo' | 'clip', number> & Partial<Record<OptionalKind, number>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The limits from `GET /v1/config`'s `config`; null when either key is missing or malformed. */
export const limitsFromConfig = (config: Record<string, unknown>): UploadLimits | null => {
  const types = config['media.upload.mime_types'];
  const sizes = config['media.upload.max_bytes'];
  if (!isRecord(types) || !isRecord(sizes)) return null;
  const validList = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((t) => typeof t === 'string');
  const validMax = (max: unknown): max is number =>
    typeof max === 'number' && Number.isInteger(max) && max > 0;
  for (const kind of ['photo', 'clip'] as const) {
    if (!validList(types[kind]) || !validMax(sizes[kind])) return null;
  }
  // Evidence is optional (0111: cleared to stop evidence uploads), and so are voice (P-0800) and
  // the messaging kinds (0228): each is kept only when both its entries are valid.
  const limits: UploadLimits = {
    mimeTypes: { photo: types.photo as string[], clip: types.clip as string[] },
    maxBytes: { photo: sizes.photo as number, clip: sizes.clip as number },
  };
  for (const kind of OPTIONAL_KINDS) {
    if (validList(types[kind]) && validMax(sizes[kind])) {
      limits.mimeTypes[kind] = types[kind];
      limits.maxBytes[kind] = sizes[kind];
    }
  }
  return limits;
};

export type Refusal =
  /** The file could not be read or re-encoded on the device: pick another. */
  | { reason: 'unreadable' }
  | { reason: 'unsupported_type' }
  | { reason: 'too_large'; limit: number }
  | { reason: 'too_long'; limit: number }
  /** No limits for this kind in config (evidence cleared): not offered now. */
  | { reason: 'unavailable' };

/** Why a prepared file would be refused, checked before any call; null when it may go. */
export const checkFile = (file: PreparedFile, limits: UploadLimits): Refusal | null => {
  const types = limits.mimeTypes[file.kind];
  const max = limits.maxBytes[file.kind];
  if (!types || max === undefined) return { reason: 'unavailable' };
  if (!types.includes(file.mimeType)) return { reason: 'unsupported_type' };
  if (file.bytes > max) return { reason: 'too_large', limit: max };
  if (file.kind === 'voice_prompt' && (file.durationMs ?? 0) > VOICE_SCHEMA_MAX_MS) {
    return { reason: 'too_long', limit: VOICE_SCHEMA_MAX_MS };
  }
  if (file.kind === 'clip' && (file.durationMs ?? 0) > CLIP_MAX_MS) {
    return { reason: 'too_long', limit: CLIP_MAX_MS };
  }
  return null;
};

/** 64 lower-case hex characters of a SHA-256 digest. */
export const toHex = (digest: ArrayBuffer): string =>
  Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * JPEG segments that carry metadata: APP1 (EXIF with its GPS block, XMP), APP13 (IPTC) and COM
 * (free text).
 */
const METADATA_SEGMENTS: ReadonlySet<number> = new Set([0xe1, 0xed, 0xfe]);

/**
 * Whether `bytes` are a JPEG whose header has no metadata segment (P-0668). Anything that is not
 * a well-formed JPEG header up to its image data is not "free": the photo is not sent.
 */
export const jpegMetadataFree = (bytes: Uint8Array): boolean => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let at = 2;
  while (at + 2 <= bytes.length) {
    if (bytes[at] !== 0xff) return false;
    const marker = bytes[at + 1]!;
    // Start of Scan: the rest is image data, with no segments to read.
    if (marker === 0xda) return true;
    if (METADATA_SEGMENTS.has(marker) || at + 4 > bytes.length) return false;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2) return false;
    at += 2 + length;
  }
  return false;
};

/**
 * The JPEG in `bytes` without its APP1 (EXIF with its GPS block, XMP), APP13 (IPTC) and COM
 * segments, the image data copied as it is up to and including its end (EOI): nothing appended
 * after the image (a gain map, a second image with its own EXIF) is kept. Null when `bytes` are not
 * a well-formed JPEG header with image data and an end (P-0668). The re-encode already drops the location, but the platform encoder writes
 * a small EXIF block of its own (colour space, size); none of it is sent.
 */
export const stripJpegMetadata = (bytes: Uint8Array): Uint8Array | null => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let at = 2;
  while (at + 2 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    // Start of Scan: the image data (and, in a progressive JPEG, its later scans) up to the
    // first EOI. Inside the data a 0xFF byte is always followed by 0x00 or a marker, so the first
    // FF D9 is the end of the image.
    if (marker === 0xda) {
      let end = at + 2;
      while (end + 1 < bytes.length && !(bytes[end] === 0xff && bytes[end + 1] === 0xd9)) end += 1;
      if (end + 1 >= bytes.length) return null;
      kept.push(bytes.subarray(at, end + 2));
      const out = new Uint8Array(kept.reduce((sum, part) => sum + part.length, 0));
      let offset = 0;
      for (const part of kept) {
        out.set(part, offset);
        offset += part.length;
      }
      return out;
    }
    if (at + 4 > bytes.length) return null;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2 || at + 2 + length > bytes.length) return null;
    if (!METADATA_SEGMENTS.has(marker)) kept.push(bytes.subarray(at, at + 2 + length));
    at += 2 + length;
  }
  return null;
};

/** The plan an upgrade flow's upload is for (P4, GD4). */
export type UpgradePlan = 'premium' | 'gold';

/** What the pipeline needs from the device and the API. */
export interface UploadPorts {
  /** Resize and re-encode a photo (`resize`); describe a clip as picked (`resize` null). */
  prepare: (file: PickedFile, resize: PhotoResize | null) => Promise<PreparedFile>;
  readBytes: (uri: string) => Promise<ArrayBuffer>;
  sha256: (bytes: ArrayBuffer) => Promise<ArrayBuffer>;
  /** `POST /v1/media/upload-url`. */
  requestUpload: (body: {
    kind: UploadKind;
    mime_type: string;
    bytes: number;
    sha256: string;
    /** P4, GD4 (P-0924): the plan being upgraded to (P-0886); its cap applies. */
    upgrade_plan?: UpgradePlan;
  }) => Promise<MediaUpload>;
  /**
   * The `PUT` to the presigned URL; rejects on a network failure or a non-2xx answer, and stops
   * when `signal` aborts (P-1185).
   */
  put: (
    upload: MediaUpload,
    bytes: ArrayBuffer,
    onProgress: (sent: number) => void,
    signal?: AbortSignal,
  ) => Promise<void>;
  /** `POST /v1/media/{id}/complete`. */
  complete: (mediaId: string) => Promise<MediaAssetState>;
  online: () => boolean;
  /** Resolves when the phone is back online; rejects, and stops listening, when `signal` aborts. */
  waitOnline: (signal?: AbortSignal) => Promise<void>;
  /** Resolves after `ms`; rejects early when `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
}

export type UploadState =
  | { phase: 'preparing' }
  | { phase: 'uploading'; progress: number }
  | { phase: 'finishing' }
  | { phase: 'done'; asset: MediaAssetState }
  | { phase: 'refused'; refusal: Refusal }
  | { phase: 'failed'; error: AppError };

export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000] as const;

/**
 * P-1185 (TRX-959; P-1127 survey N6): the longest an upload waits for the connection to come back.
 * After it the upload fails as `no_connection`, so the row says so with its way out instead of
 * "uploading" for as long as the phone is offline, and another file can be added.
 */
export const OFFLINE_WAIT_MS = 60_000;

/** A rejection that is not the API's: the `PUT` or the network failed before an answer. */
const asAppError = (thrown: unknown): AppError =>
  thrown instanceof AppError ? thrown : clientError('no_connection');

/** Thrown when the member cancels (P-1185): the run stops at its next step. */
class Cancelled extends Error {}
const stopIfCancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new Cancelled();
};

/**
 * Waits for the connection, at most `OFFLINE_WAIT_MS`, and no longer than the member wants: a
 * cancel stops the wait at once. Either way the network listener and the timer are let go.
 */
const waitForConnection = async (ports: UploadPorts, signal?: AbortSignal): Promise<void> => {
  const done = new AbortController();
  const stop = () => done.abort();
  signal?.addEventListener('abort', stop);
  try {
    await Promise.race([
      ports.waitOnline(done.signal),
      ports.sleep(OFFLINE_WAIT_MS, done.signal).then(() => {
        throw clientError('no_connection');
      }),
    ]);
  } catch (thrown) {
    stopIfCancelled(signal);
    throw thrown;
  } finally {
    done.abort();
    signal?.removeEventListener('abort', stop);
  }
};

/** Runs `step`, again after each delay while it fails with something worth trying again. */
const withRetry = async <T>(
  ports: UploadPorts,
  step: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    stopIfCancelled(signal);
    if (!ports.online()) await waitForConnection(ports, signal);
    try {
      return await step();
    } catch (thrown) {
      stopIfCancelled(signal);
      const error = asAppError(thrown);
      const delay = RETRY_DELAYS_MS[attempt];
      if (error.retry !== 'backoff' || delay === undefined) throw error;
      await ports.sleep(delay, signal).catch(() => stopIfCancelled(signal));
    }
  }
};

/**
 * Uploads one picked file, reporting each state to `onState`. Resolves with the last state:
 * `done` with the asset (a photo or clip in its slot, `processing` until the check ends),
 * `refused` before any call, or `failed` with the API's or the network's error. P-1185: when
 * `signal` aborts (the member cancelled) the run stops at its next step, a `PUT` under way
 * included, and nothing more is reported; it resolves as `failed` for a caller still waiting.
 */
export const uploadMedia = async (
  picked: PickedFile,
  limits: UploadLimits,
  ports: UploadPorts,
  onState: (state: UploadState) => void = () => {},
  upgradePlan?: UpgradePlan,
  signal?: AbortSignal,
): Promise<UploadState> => {
  const report = (state: UploadState) => {
    if (!signal?.aborted) onState(state);
    return state;
  };
  report({ phase: 'preparing' });
  try {
    let file: PreparedFile;
    try {
      file = await ports.prepare(
        picked,
        isImageKind(picked.kind) ? photoResize(picked.width, picked.height) : null,
      );
    } catch {
      return report({ phase: 'refused', refusal: { reason: 'unreadable' } });
    }
    // What is declared, checked, hashed and sent is the bytes as read: the size `prepare`
    // reported is only an estimate, and a signed `PUT` must carry exactly the declared length.
    let bytes = await ports.readBytes(file.uri);
    // A photo leaves the phone only as a JPEG with no metadata segment (P-0668): never its EXIF
    // or location. Its metadata segments are cut out here; what is not a JPEG is not sent.
    if (isImageKind(file.kind)) {
      const clean = stripJpegMetadata(new Uint8Array(bytes));
      if (!clean || !jpegMetadataFree(clean)) {
        return report({ phase: 'refused', refusal: { reason: 'unreadable' } });
      }
      bytes = clean.slice().buffer;
    }
    const size = bytes.byteLength;
    const refusal = checkFile({ ...file, bytes: size }, limits);
    if (refusal) return report({ phase: 'refused', refusal });
    const sha256 = toHex(await ports.sha256(bytes));
    const declare = {
      kind: file.kind,
      mime_type: file.mimeType,
      bytes: size,
      sha256,
      ...(upgradePlan ? { upgrade_plan: upgradePlan } : {}),
    };

    let upload = await withRetry(ports, () => ports.requestUpload(declare), signal);
    let resent = false;
    let reasked = false;
    for (;;) {
      report({ phase: 'uploading', progress: 0 });
      try {
        await withRetry(
          ports,
          async () => {
            // A URL past its time is asked for again: the same hash keeps the same asset.
            if (Date.parse(upload.expires_at) <= ports.now()) {
              upload = await ports.requestUpload(declare);
            }
            await ports.put(
              upload,
              bytes,
              (sent) => report({ phase: 'uploading', progress: Math.min(1, sent / size) }),
              signal,
            );
          },
          signal,
        );
      } catch (thrown) {
        // The store refused the URL (a device clock behind the expiry): one fresh URL, then on.
        if (asAppError(thrown).status === 403 && !reasked) {
          reasked = true;
          upload = await withRetry(ports, () => ports.requestUpload(declare), signal);
          continue;
        }
        throw thrown;
      }
      report({ phase: 'finishing' });
      try {
        const asset = await withRetry(ports, () => ports.complete(upload.media_id), signal);
        return report({ phase: 'done', asset });
      } catch (thrown) {
        const error = asAppError(thrown);
        // The stored object did not match what was declared: send it once more.
        if (error.reason === 'upload_mismatch' && !resent) {
          resent = true;
          continue;
        }
        throw error;
      }
    }
  } catch (thrown) {
    return report({ phase: 'failed', error: asAppError(thrown) });
  }
};
