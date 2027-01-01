import { sql } from 'drizzle-orm';
import type { QuerySql } from './otp-sms';
import { idleAllowanceMs, type Tx } from './transactions';

// Vendor call timeouts (P-1005, TRX-781): each outbound vendor call reads its timeout from an
// admin-managed remote_config key (group `vendors`, migration 0293) where the call is made. The
// fallbacks are the values the code used as constants, so nothing changes until an admin edits a
// key. Shared by the API and the worker.

/** A vendor timeout key's coded fallback and its bounds, all in milliseconds. */
export interface VendorTimeoutRule {
  readonly fallback: number;
  readonly min: number;
  readonly max: number;
}

/** Every vendor timeout key, with the fallback and bounds 0293 (and 0281) seed. */
export const VENDOR_TIMEOUTS = {
  'vendors.oauth_jwks.timeout_ms': { fallback: 2000, min: 500, max: 30000 },
  'vendors.pwned.timeout_ms': { fallback: 3000, min: 500, max: 30000 },
  'vendors.r2.digest_timeout_ms': { fallback: 60000, min: 5000, max: 300000 },
  'vendors.aws.timeout_ms': { fallback: 5000, min: 500, max: 30000 },
  'vendors.default.timeout_ms': { fallback: 10000, min: 500, max: 30000 },
  'vendors.revenuecat.timeout_ms': { fallback: 5000, min: 500, max: 30000 },
  'vendors.flutterwave.timeout_ms': { fallback: 10000, min: 500, max: 30000 },
  'vendors.twilio.timeout_ms': { fallback: 10000, min: 500, max: 30000 },
  // Seeded by 0281 (P-0993, TRX-768); 0293 moves it to group `vendors`.
  'vendors.r2.timeout_ms': { fallback: 5000, min: 1000, max: 30000 },
  // Seeded by 0364 (P-1362, TRX-1137): IndexFaces' own timeout, inside AWS's 3-minute window.
  'vendors.aws.index_faces_timeout_ms': { fallback: 5000, min: 500, max: 30000 },
} as const satisfies Record<string, VendorTimeoutRule>;

export type VendorTimeoutKey = keyof typeof VENDOR_TIMEOUTS;

/**
 * The timeout `value` (a key's stored value) gives: the value when it is a whole number within the
 * key's bounds, else the key's coded fallback. A value out of bounds is not clamped to the nearer
 * bound: it falls back, as an unset or malformed value does.
 */
export const vendorTimeoutFrom = (key: VendorTimeoutKey, value: unknown): number => {
  const rule: VendorTimeoutRule = VENDOR_TIMEOUTS[key];
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= rule.min &&
    value <= rule.max
    ? value
    : rule.fallback;
};

/** Reads a vendor timeout in the caller's transaction (see `vendorTimeoutFrom`). */
export const readVendorTimeout = async (tx: Tx, key: VendorTimeoutKey): Promise<number> => {
  const [row] = await tx.execute<{ value: unknown }>(sql`
    SELECT value FROM remote_config WHERE key = ${key}`);
  return vendorTimeoutFrom(key, row?.value);
};

/**
 * Reads a vendor timeout on a postgres.js handle (`database.sql`), as the worker reads its keys
 * when a run starts (see `vendorTimeoutFrom`).
 */
export const readVendorTimeoutSql = async (
  query: QuerySql,
  key: VendorTimeoutKey,
): Promise<number> => {
  const [row] = await query<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${key}`;
  return vendorTimeoutFrom(key, row?.value);
};

/**
 * The idle allowance (`allowIdle`, P-1390) for a transaction that makes `calls` calls under `key`
 * inside it: the key's upper bound per call, so an admin raising the timeout never ends the
 * transaction first.
 */
export const vendorIdleMs = (key: VendorTimeoutKey, calls = 1): number =>
  idleAllowanceMs(VENDOR_TIMEOUTS[key].max, calls);
