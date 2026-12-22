import { z } from 'zod';

// The detection thresholds in remote config, `security.detect.<rule>` (MOD-17-WRK-02, P-0846;
// TRX-620; plan §3.1, §4.2, rule 8; [ADM A32]; GAP-MOD17-07: every rule is seeded null, off, until
// the owner sets it). One shape for the admin write and the worker's read: the admin console
// refuses a value that does not fit (422), and the worker treats null or a value that does not fit
// as off. Shapes as ruled by api-coordinator on 22 Dec 2026, and described on the keys (migration
// 0244).

/** The eight rules of `security_detections` [SQL comment], in that order. */
export const DETECT_RULES = [
  'credential_stuffing',
  'password_spraying',
  'otp_abuse',
  'signup_farming',
  'scraping',
  'webhook_forgery',
  'error_spike',
  'admin_attack',
] as const;
export type DetectRule = (typeof DETECT_RULES)[number];

export const DETECT_KEY_PREFIX = 'security.detect.';
export const detectKey = (rule: DetectRule) => `${DETECT_KEY_PREFIX}${rule}` as const;

/** **Recommendation**: a window of a minute to a day; the job runs every minute. */
export const DETECT_WINDOW_MAX_MINUTES = 1440;

const count = (min: number) => z.number().int().min(min);

/** `{window_minutes, threshold}`: how many events within the window fire the rule. */
export const DetectThresholdsSchema = z.strictObject({
  window_minutes: count(1).max(DETECT_WINDOW_MAX_MINUTES),
  threshold: count(1),
});
export type DetectThresholds = z.infer<typeof DetectThresholdsSchema>;

/**
 * Password spraying, `{window_minutes, threshold, accounts}`: at least `accounts` distinct accounts
 * failed from one network within the window, each at most `threshold` times (a few tries on many).
 */
export const SprayingThresholdsSchema = DetectThresholdsSchema.extend({
  accounts: count(2),
});
export type SprayingThresholds = z.infer<typeof SprayingThresholdsSchema>;

const schemaFor = (rule: DetectRule) =>
  rule === 'password_spraying' ? SprayingThresholdsSchema : DetectThresholdsSchema;

const ruleOf = (key: string): DetectRule | null => {
  if (!key.startsWith(DETECT_KEY_PREFIX)) return null;
  const rule = key.slice(DETECT_KEY_PREFIX.length);
  return (DETECT_RULES as readonly string[]).includes(rule) ? (rule as DetectRule) : null;
};

/**
 * A field error for a value written to a `security.detect.*` key, or null when it fits (or is null,
 * "off", or the key is not one of them).
 */
export const detectThresholdsProblem = (key: string, value: unknown): string | null => {
  const rule = ruleOf(key);
  if (!rule || value === null) return null;
  const parsed = schemaFor(rule).safeParse(value);
  if (parsed.success) return null;
  return rule === 'password_spraying'
    ? `Expected {window_minutes: 1–${DETECT_WINDOW_MAX_MINUTES}, threshold: at least 1, accounts: at least 2}`
    : `Expected {window_minutes: 1–${DETECT_WINDOW_MAX_MINUTES}, threshold: at least 1}`;
};

/** A rule's thresholds as stored, or null when the rule is off (null or a value that does not fit). */
export function readDetectThresholds(
  rule: 'password_spraying',
  value: unknown,
): SprayingThresholds | null;
export function readDetectThresholds(rule: DetectRule, value: unknown): DetectThresholds | null;
export function readDetectThresholds(rule: DetectRule, value: unknown) {
  if (value === null || value === undefined) return null;
  const parsed = schemaFor(rule).safeParse(value);
  return parsed.success ? parsed.data : null;
}
