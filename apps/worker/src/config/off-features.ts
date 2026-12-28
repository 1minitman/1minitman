// P-1163 (TRX-937): optional settings that switch a feature off when unset say so once at start,
// outside local, as "<feature> off: <NAME> not set" with `missing: [names]`. Names only: never a
// value, a prefix or a length. Features that already warn in this shape (the alert channels,
// REDIS_URL) are not listed here. The API keeps its own copy (apps never import each other).
import { SITE_DEPLOYER_ENV } from '../site/placeholders';

/** A feature that is off while any of its settings is unset (blank counts as unset). */
export interface OptionalFeature {
  readonly feature: string;
  readonly names: readonly string[];
}

/** The worker's optional features from survey P-1161 rows (b) and (c). */
export const WORKER_OPTIONAL_FEATURES: readonly OptionalFeature[] = [
  // W28: the website deployer (the zone id is a database row; site.publish warns for it).
  { feature: 'website publish', names: SITE_DEPLOYER_ENV },
  // W29: the smoke check through Cloudflare Access (staging only).
  {
    feature: 'site smoke check through Cloudflare Access',
    names: ['CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET'],
  },
  // W18: Termii SMS (owner-choice vendor).
  { feature: 'Termii SMS', names: ['TERMII_API_KEY', 'TERMII_SENDER_ID', 'TERMII_BASE_URL'] },
  // W19: Expo enhanced push security (push still sends).
  { feature: 'Expo push access token', names: ['EXPO_PUSH_ACCESS_TOKEN'] },
  // W24: the translation snapshot integrity check.
  { feature: 'translation snapshot check', names: ['R2_BUCKET_I18N_SNAPSHOTS'] },
  // W25, W26: store and web billing sync.
  { feature: 'RevenueCat billing sync', names: ['REVENUECAT_SECRET_API_KEY'] },
  { feature: 'Flutterwave billing sync', names: ['FLUTTERWAVE_SECRET_KEY'] },
  // W30: error reporting.
  { feature: 'error reporting', names: ['SENTRY_DSN_WORKER'] },
  // W31: replay of erasure-log entries signed with the previous key (key rotation only).
  { feature: 'erasure log previous-key replay', names: ['ERASURE_LOG_HMAC_KEY_PREVIOUS'] },
];

const isSet = (value: string | undefined): boolean => (value?.trim() ?? '') !== '';

/** The warn lines for `features` (empty on local): one per feature that lacks a setting. */
export const offFeatureLines = (
  appEnv: string,
  features: readonly OptionalFeature[],
  source: Record<string, string | undefined>,
): { message: string; fields: { missing: string[] } }[] => {
  if (appEnv === 'local') return [];
  return features.flatMap(({ feature, names }) => {
    const missing = names.filter((name) => !isSet(source[name]));
    return missing.length === 0
      ? []
      : [{ message: `${feature} off: ${missing.join(', ')} not set`, fields: { missing } }];
  });
};

/** Once at startup: writes each line through `warn`; returns how many features are off. */
export const warnOffFeatures = (
  appEnv: string,
  features: readonly OptionalFeature[],
  source: Record<string, string | undefined>,
  warn: (message: string, fields: Record<string, unknown>) => void,
): number => {
  const lines = offFeatureLines(appEnv, features, source);
  for (const { message, fields } of lines) warn(message, fields);
  return lines.length;
};
