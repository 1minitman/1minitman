import {
  MEDIA_MAX_BYTES_CEILING,
  MESSAGING_UPLOAD_KINDS,
  PROFILE_UPLOAD_KINDS,
  type MediaUploadKind,
  type MessagingUploadKind,
  type ProfileUploadKind,
} from '@1minitman/contracts';

// The member's media (MOD-04-API-04; MOD-04 plan §4.3 rules 6–13; TRX-204). Pure: the limits from
// remote config, and the slot arithmetic of order, main and delete.

export type SlotKind = 'photo' | 'clip';

/** A photo or clip takes a profile slot; a voice prompt is referenced by a prompt answer. */
export const isSlotted = (kind: string): kind is SlotKind => kind === 'photo' || kind === 'clip';

/** `profile_media.position` is 1–20 [SQL]: no plan may hold more slots of one kind. */
export const MAX_SLOTS = 20;

/** The life bounds of `media.upload.url_ttl_seconds` (its seeded min and max). */
export const URL_TTL_RANGE = { min: 60, max: 3600 } as const;

/** One kind's limits: the accepted types and the size ceiling. */
export interface KindLimits {
  mimeTypes: readonly string[];
  maxBytes: number;
}

export interface UploadLimits {
  mimeTypes: Record<ProfileUploadKind, readonly string[]>;
  maxBytes: Record<ProfileUploadKind, number>;
  /** The `evidence` entries (P-0503, GAP-MOD04-27, PLACEHOLDER): null while an owner has not set them. */
  evidence: KindLimits | null;
  /** The messaging kinds' entries (P-0803): each null while it is not set (503 for that kind). */
  messaging: Record<MessagingUploadKind, KindLimits | null>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One kind's entry of the two keys, or null when either is missing or not of its shape. */
const kindLimits = (
  mimeTypes: Record<string, unknown>,
  maxBytes: Record<string, unknown>,
  kind: string,
): KindLimits | null => {
  const types = mimeTypes[kind];
  const bytes = maxBytes[kind];
  if (!Array.isArray(types) || !types.every((type) => typeof type === 'string')) return null;
  if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 1) return null;
  return {
    mimeTypes: types.map((type: string) => type.trim().toLowerCase()),
    maxBytes: Math.min(bytes, MEDIA_MAX_BYTES_CEILING),
  };
};

/**
 * `media.upload.mime_types` and `media.upload.max_bytes` (GAP-MOD04-10), or null when either is
 * not set or not of its shape for a profile kind: then nothing is signed (503), since no limit is
 * invented. A size above the schema's ceiling is held at the ceiling. The `evidence` entries are
 * optional (P-0503): while they are not set, only evidence uploads answer 503.
 */
export const parseUploadLimits = (mimeTypes: unknown, maxBytes: unknown): UploadLimits | null => {
  if (!isRecord(mimeTypes) || !isRecord(maxBytes)) return null;
  const limits = { mimeTypes: {}, maxBytes: {} } as UploadLimits;
  for (const kind of PROFILE_UPLOAD_KINDS) {
    const own = kindLimits(mimeTypes, maxBytes, kind);
    if (!own) return null;
    limits.mimeTypes[kind] = own.mimeTypes;
    limits.maxBytes[kind] = own.maxBytes;
  }
  limits.evidence = kindLimits(mimeTypes, maxBytes, 'evidence');
  limits.messaging = {} as UploadLimits['messaging'];
  for (const kind of MESSAGING_UPLOAD_KINDS) {
    limits.messaging[kind] = kindLimits(mimeTypes, maxBytes, kind);
  }
  return limits;
};

const isMessagingKind = (kind: string): kind is MessagingUploadKind =>
  (MESSAGING_UPLOAD_KINDS as readonly string[]).includes(kind);

/** The limits of `kind`, or null for evidence or a messaging kind while its entries are not set. */
export const limitsOfKind = (limits: UploadLimits, kind: MediaUploadKind): KindLimits | null =>
  kind === 'evidence'
    ? limits.evidence
    : isMessagingKind(kind)
      ? limits.messaging[kind]
      : { mimeTypes: limits.mimeTypes[kind], maxBytes: limits.maxBytes[kind] };

/** A whole number from config, or `fallback` when the key is not set or not one. */
export const wholeNumber = (value: unknown, fallback: number, min = 0): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min ? value : fallback;

/** The URL life, held inside its seeded range. */
export const urlTtlSeconds = (value: unknown, fallback: number): number =>
  Math.min(URL_TTL_RANGE.max, Math.max(URL_TTL_RANGE.min, wholeNumber(value, fallback, 1)));

/** One slot as the arithmetic needs it. */
export interface SlotRef {
  media_id: string;
  kind: SlotKind;
  position: number;
  is_main: boolean;
}

/** The member's slots of one kind, by position. */
export const slotsOf = <T extends SlotRef>(slots: readonly T[], kind: SlotKind): T[] =>
  slots.filter((slot) => slot.kind === kind).sort((a, b) => a.position - b.position);

export type OrderPlan =
  | { outcome: 'ok'; photo: string[]; clip: string[] }
  | { outcome: 'not_the_slots' }
  | { outcome: 'main_moved' };

/**
 * `PATCH /v1/me/media/order`: `order` must be exactly the member's slots; each kind keeps the
 * order its ids appear in. While a main photo exists it must stay the first photo (rule 11).
 */
export const planOrder = (slots: readonly SlotRef[], order: readonly string[]): OrderPlan => {
  const byId = new Map(slots.map((slot) => [slot.media_id, slot]));
  if (order.length !== slots.length || new Set(order).size !== order.length) {
    return { outcome: 'not_the_slots' };
  }
  if (!order.every((id) => byId.has(id))) return { outcome: 'not_the_slots' };
  const photo = order.filter((id) => byId.get(id)?.kind === 'photo');
  const clip = order.filter((id) => byId.get(id)?.kind === 'clip');
  const main = slots.find((slot) => slot.is_main);
  if (main && photo[0] !== main.media_id) return { outcome: 'main_moved' };
  return { outcome: 'ok', photo, clip };
};

/**
 * `PUT /v1/me/media/main`: the photos in their new order. The new main takes slot 1 and the
 * photo that held slot 1 takes the new main's old place; every other photo stays.
 */
export const planMain = (photos: readonly SlotRef[], mediaId: string): string[] => {
  const ids = slotsOf(photos, 'photo').map((slot) => slot.media_id);
  const from = ids.indexOf(mediaId);
  if (from <= 0) return ids;
  [ids[0], ids[from]] = [ids[from]!, ids[0]!];
  return ids;
};

/** True when the ids are already the slots' order (nothing to write). */
export const sameOrder = (slots: readonly SlotRef[], ids: readonly string[]): boolean =>
  slots.length === ids.length && slots.every((slot, index) => slot.media_id === ids[index]);

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));
const startsAt = (head: Uint8Array, at: number, expected: readonly number[]) =>
  head.length >= at + expected.length && expected.every((byte, i) => head[at + i] === byte);
/** ISO base media brands of a HEIC or HEIF still image (`ftyp` box, bytes 8 to 11). */
const HEIF_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'];
/**
 * P-1055 (TRX-831): the major brands (`ftyp` bytes 8 to 11) each ISO base media type accepts, so
 * a HEIC image or an M4A file no longer passes as a clip. MP4 video: the ISO and MP4 family, AVC,
 * DASH and iTunes video; QuickTime: `qt  `; M4A audio: the iTunes audio brands and the generic
 * ISO and MP4 brands Android recorders write (a container brand cannot say whether the tracks are
 * audio only; the transcoder decides that).
 */
const MP4_VIDEO_BRANDS = [
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'dash',
  'M4V ',
];
const QUICKTIME_BRANDS = ['qt  '];
const M4A_BRANDS = ['M4A ', 'M4B ', 'isom', 'iso2', 'mp41', 'mp42'];
const ftypBrand = (head: Uint8Array, brands: readonly string[]) =>
  startsAt(head, 4, ascii('ftyp')) && brands.some((brand) => startsAt(head, 8, ascii(brand)));

/**
 * The file signatures (magic bytes) of the types an upload may declare. A renamed file
 * (a PDF sent as `image/jpeg`, a script sent as `application/pdf`) does not start like its type.
 */
const SIGNATURES: Readonly<Record<string, (head: Uint8Array) => boolean>> = {
  'image/jpeg': (head) => startsAt(head, 0, [0xff, 0xd8, 0xff]),
  'image/png': (head) => startsAt(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'image/webp': (head) => startsAt(head, 0, ascii('RIFF')) && startsAt(head, 8, ascii('WEBP')),
  'image/heic': (head) =>
    startsAt(head, 4, ascii('ftyp')) &&
    HEIF_BRANDS.some((brand) => startsAt(head, 8, ascii(brand))),
  'image/heif': (head) =>
    startsAt(head, 4, ascii('ftyp')) &&
    HEIF_BRANDS.some((brand) => startsAt(head, 8, ascii(brand))),
  'application/pdf': (head) => startsAt(head, 0, ascii('%PDF-')),
  // ISO base media (MP4, QuickTime, M4A): an `ftyp` box first, with a brand of the type.
  'video/mp4': (head) => ftypBrand(head, MP4_VIDEO_BRANDS),
  'video/quicktime': (head) => ftypBrand(head, QUICKTIME_BRANDS),
  'audio/mp4': (head) => ftypBrand(head, M4A_BRANDS),
  // Ogg pages (Vorbis or Opus).
  'audio/ogg': (head) => startsAt(head, 0, ascii('OggS')),
  'audio/opus': (head) => startsAt(head, 0, ascii('OggS')),
  // AAC: an ADTS frame (12-bit sync, layer 0) or an ADIF header.
  'audio/aac': (head) =>
    (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xf6) === 0xf0) ||
    startsAt(head, 0, ascii('ADIF')),
};

/**
 * Whether an object's first bytes match its declared type. A type with no known signature does
 * not match: the check fails closed for every kind (coordinator, 14 Dec 2026; GAP-MOD04-43, TRX-304).
 */
export const matchesSignature = (mime: string, head: Uint8Array): boolean => {
  const type = mime.trim().toLowerCase();
  // Own keys only: an inherited name ('constructor') is no signature.
  return Object.hasOwn(SIGNATURES, type) ? SIGNATURES[type]!(head) : false;
};

/**
 * Whether a type has a known signature. `media.upload.mime_types` is admin-edited: a type added
 * there without one is refused at upload-url (415), before the member uploads anything, rather
 * than failing every complete as `type_mismatch` (P-0518, review).
 */
export const hasSignature = (mime: string): boolean =>
  Object.hasOwn(SIGNATURES, mime.trim().toLowerCase());

/**
 * GAP-MOD04-43 (SECURITY): no transcoder sanitises a PDF yet (scripts, attachments, metadata), so
 * PDF evidence is refused in production. Closing the gap, with a sanitiser in `media.process`, is
 * what turns this to true; staging and development take PDFs already, through the placeholder.
 */
export const PDF_SANITISER_READY = false;

/** Whether `POST /v1/media/upload-url` refuses this evidence type in this environment (422). */
export const pdfEvidenceRefused = (
  appEnv: string | undefined,
  kind: string,
  mimeType: string,
  sanitiserReady = PDF_SANITISER_READY,
): boolean =>
  !sanitiserReady &&
  appEnv === 'production' &&
  kind === 'evidence' &&
  mimeType.trim().toLowerCase() === 'application/pdf';
