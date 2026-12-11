import { createHash } from 'node:crypto';

/**
 * The device fingerprint and the integrity verdict (MOD-03 rules 10 and 11, [TR §13.2]).
 *
 * Fingerprint: the server never derives one. The app sends an opaque install identifier; the
 * server keeps only its SHA-256 (`devices.fingerprint_hash`, `login_attempts.device_fingerprint_hash`).
 * What the app uses as the identifier, and the field that carries it, belong to MOD-03-API-03 (GAP-MOD03-17);
 * a web client sends none.
 */

/** Printable ASCII, 8 to 128 characters: what an install identifier can look like. */
const FINGERPRINT_SHAPE = /^[\x21-\x7e]{8,128}$/;

/** SHA-256 hex of a well-formed install identifier, or null when the value cannot be one. */
export const fingerprintHash = (raw: string | undefined | null): string | null => {
  if (raw === undefined || raw === null || !FINGERPRINT_SHAPE.test(raw)) return null;
  return createHash('sha256').update(raw).digest('hex');
};

/** `devices.integrity_verdict` [SQL]. */
export type IntegrityVerdict =
  'meets_strong' | 'meets_device' | 'meets_basic' | 'failed' | 'unavailable';

export const INTEGRITY_VERDICTS: readonly IntegrityVerdict[] = [
  'meets_strong',
  'meets_device',
  'meets_basic',
  'failed',
  'unavailable',
];

/**
 * Whether a sign-up or sign-in may go on with this verdict (rule 10). Only `failed` refuses
 * (403 `integrity_failed`); `unavailable` (vendor down or not configured, or a web client) goes on
 * and is stored and logged. Decided by the coordinator (GAP-MOD03-18); the real Play Integrity and App Attest adapters need vendor keys (owner items).
 */
export const integrityAllows = (verdict: IntegrityVerdict): boolean => verdict !== 'failed';

/**
 * What a device says about itself, kept for display only (TRX-182): the model and the system
 * version from the client, the city from the edge. All three are untrusted: never used for a
 * decision, and cleaned by `deviceText` before they are stored or shown.
 */
export interface DeviceDetails {
  model: string | null;
  osVersion: string | null;
  city: string | null;
}

export const NO_DEVICE_DETAILS: DeviceDetails = { model: null, osVersion: null, city: null };

/** Caps of the stored text, in characters (TRX-182). */
export const DEVICE_TEXT_MAX = { model: 60, osVersion: 20, city: 80 } as const;

/**
 * Control, format (bidirectional overrides, zero-width), line and paragraph separators, and the
 * characters copy and markup give a meaning to (`{` `}` `<` `>`): none belongs in a device name
 * or a city, and each could change how N18's copy or e-mail renders.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}{}<>]/gu;

/**
 * Display text from an untrusted value: NFC, unsafe characters made spaces, runs of white space
 * made one, trimmed, then cut to `max` characters (code points, never half a pair). Null when
 * nothing is left or the value is not a string.
 */
export const deviceText = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const cleaned = value.normalize('NFC').replace(UNSAFE, ' ').replace(/\s+/gu, ' ').trim();
  if (cleaned === '') return null;
  const chars = [...cleaned];
  return chars.length <= max ? cleaned : chars.slice(0, max).join('').trimEnd();
};

/**
 * The city from Cloudflare's `cf-ipcity` header, or null. The header only comes once the zone adds
 * visitor location headers (an owner setting, as for GAP-MOD01-32), so it is often absent. A
 * header value reaches the runtime one character per byte; UTF-8 bytes (São Paulo) are decoded
 * back, and a value that is not valid UTF-8 is kept as it came.
 */
export const cityFromEdge = (raw: string | null | undefined): string | null => {
  if (typeof raw !== 'string') return null;
  let value = raw;
  const codes = [...raw].map((char) => char.codePointAt(0)!);
  if (codes.some((code) => code >= 0x80) && codes.every((code) => code <= 0xff)) {
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    if (!decoded.includes('\uFFFD')) value = decoded;
  }
  return deviceText(value, DEVICE_TEXT_MAX.city);
};

/** The client's `device` object and the edge's city, cleaned (TRX-182). */
export const deviceDetails = (
  sent: { model?: string; os_version?: string } | undefined,
  edgeCity: string | null | undefined,
): DeviceDetails => ({
  model: deviceText(sent?.model, DEVICE_TEXT_MAX.model),
  osVersion: deviceText(sent?.os_version, DEVICE_TEXT_MAX.osVersion),
  city: cityFromEdge(edgeCity),
});
