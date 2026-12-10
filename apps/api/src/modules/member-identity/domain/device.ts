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
