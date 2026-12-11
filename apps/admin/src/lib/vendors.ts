import type { AdminVendorSchema, VENDORS } from '@1minitman/contracts';
import type { z } from 'zod';
import { formatDay } from '../auth/format';
import { t, type MessageKey } from './i18n';
import { LIMITS } from './rbac';

// The A31h vendors (MOD-02-ADM-02b): pure helpers. One card per vendor, read-only but for a
// secret rotation request a second admin approves (GAP-MOD02-25). Names and their lines are the
// console's copy per vendor (GAP-MOD02-74); health is the 24-hour probe record (GAP-MOD02-75);
// a secret shows only its version, last four and dates, never its name (GAP-MOD02-27, -78).

export type Vendor = z.infer<typeof AdminVendorSchema>;
export type VendorKey = (typeof VENDORS)[number];

/** "Termii", "AWS Rekognition Face Liveness": the console's name for each vendor. */
export const vendorName = (vendor: VendorKey) => t(`admin.vendors.name_${vendor}` as MessageKey);

/** "Text message codes (first choice)": what we use the vendor for. */
export const vendorWhat = (vendor: VendorKey) => t(`admin.vendors.what_${vendor}` as MessageKey);

/** The plan's card for a vendor that is not connected at launch (plan §6, GAP-MOD02-80). */
export const notConnected = (vendor: VendorKey) => vendor === 'carrier';

/** "99.6%": a 0–1 rate with at most one decimal. */
export const percentText = (rate: number) =>
  `${(Math.round(rate * 1_000) / 10).toLocaleString('en-US')}%`;

/** "1.8 s" or "640 ms". */
export const latencyText = (ms: number) =>
  ms >= 1_000 ? `${(Math.round(ms / 100) / 10).toLocaleString('en-US')} s` : `${ms} ms`;

/**
 * The health line under a vendor (GAP-MOD02-75): its state, the share of probes that were ok in
 * 24 hours and the last probe's latency, as far as they are known.
 */
export const healthText = (vendor: Pick<Vendor, 'vendor' | 'health'>) => {
  if (notConnected(vendor.vendor)) return t('admin.vendors.health_not_connected');
  const { health } = vendor;
  if (health.status === 'not_monitored') return t('admin.vendors.health_not_monitored');
  const parts = [
    t(health.status === 'ok' ? 'admin.vendors.health_ok' : 'admin.vendors.health_failing'),
  ];
  if (health.ok_rate_24h !== null) {
    parts.push(t('admin.vendors.health_rate', { rate: percentText(health.ok_rate_24h) }));
  }
  if (health.latency_ms !== null) parts.push(latencyText(health.latency_ms));
  return parts.join(' · ');
};

/** Vendors whose probes fail: the page's banner, one per vendor (GAP-MOD02-76). */
export const failing = (rows: readonly Vendor[]) =>
  rows.filter((row) => !notConnected(row.vendor) && row.health.status === 'failing');

const shown = (value: unknown): string => {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
};

/** The non-secret settings as "key: value" lines, A to Z (rule 16, GAP-MOD02-77). */
export const settingLines = (settings: Vendor['settings']) =>
  Object.keys(settings)
    .sort()
    .map((key) => ({ key, value: shown(settings[key]) }));

/** Whether the vendor has a stored secret, and so whether it can be rotated (GAP-MOD02-79). */
export const hasSecret = (vendor: Pick<Vendor, 'secret_version'>) => vendor.secret_version !== null;

/**
 * "Secret · version v3 · ends 7f2a · rotated 2 Sep", "rotation due 1 Dec" when set; or that no
 * secret is stored (GAP-MOD02-78, -79).
 */
export const secretText = (
  vendor: Pick<Vendor, 'secret_version' | 'secret_last4' | 'last_rotated_at' | 'rotation_due_at'>,
) => {
  if (vendor.secret_version === null) return t('admin.vendors.secret_none');
  const parts = [t('admin.vendors.secret_version', { version: vendor.secret_version })];
  if (vendor.secret_last4 !== null) {
    parts.push(t('admin.vendors.secret_ends', { last4: vendor.secret_last4 }));
  }
  if (vendor.last_rotated_at !== null) {
    parts.push(t('admin.vendors.secret_rotated', { date: formatDay(vendor.last_rotated_at) }));
  }
  if (vendor.rotation_due_at !== null) {
    parts.push(t('admin.vendors.secret_due', { date: formatDay(vendor.rotation_due_at) }));
  }
  return parts.join(' · ');
};

/** A rotation request's reason: 5 to 2,000 characters after trimming. */
export const reasonError = (reason: string): MessageKey | null => {
  const length = reason.trim().length;
  return length < LIMITS.reason.min || length > LIMITS.reason.max
    ? 'admin.vendors.error_reason'
    : null;
};

/** What a waiting vendor request asks for: `config.vendor.rotate`, else a settings change. */
export const requestKind = (action: string) =>
  t(
    action === 'config.vendor.rotate'
      ? 'admin.vendors.request_rotate'
      : 'admin.vendors.request_settings',
  );
