// P-1163 (TRX-937): optional settings that switch a feature off when unset say so once at start,
// outside local, as "<feature> off: <NAME> not set" with `missing: [names]`. Names only: never a
// value, a prefix or a length. Features that already warn in this shape (the alert channels,
// REDIS_URL) are not listed here. The API keeps its own copy (apps never import each other).
import { SITE_DEPLOYER_ENV } from '../site/placeholders';

/** One vendor's settings: the vendor is usable when every name is set. */
export interface VendorSettings {
  readonly names: readonly string[];
  /** Environments where this vendor's settings are not accepted (not counted there). */
  readonly skipIn?: readonly string[];
}

/**
 * A feature that is off while any of its `names` is unset (blank counts as unset), or, with
 * `anyOf`, while no vendor in the list is fully set. `skipIn`: environments with no line.
 */
export type OptionalFeature = {
  readonly feature: string;
  readonly skipIn?: readonly string[];
} & ({ readonly names: readonly string[] } | { readonly anyOf: readonly VendorSettings[] });

/**
 * SMS (coordinator, 28 Dec 2026): one line when neither Termii nor Twilio can send, with every
 * missing name of both. Twilio sends with the account SID and auth token and a Messaging Service,
 * or (never in production) a from number, as the SMS sender chooses.
 */
export const SMS_FEATURE: OptionalFeature = {
  feature: 'SMS',
  anyOf: [
    { names: ['TERMII_API_KEY', 'TERMII_SENDER_ID', 'TERMII_BASE_URL'] },
    { names: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_MESSAGING_SERVICE_SID'] },
    {
      names: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'],
      skipIn: ['production'],
    },
  ],
};

/** Every setting name `feature` reads, once each, in order. */
export const featureNames = (feature: OptionalFeature): string[] => [
  ...new Set('names' in feature ? feature.names : feature.anyOf.flatMap(({ names }) => names)),
];

/** The worker's optional features from survey P-1161 rows (b) and (c). */
export const WORKER_OPTIONAL_FEATURES: readonly OptionalFeature[] = [
  // W28: the website deployer (the zone id is a database row; site.publish warns for it).
  { feature: 'website publish', names: SITE_DEPLOYER_ENV },
  // W29: the smoke check through Cloudflare Access, staging only: production has no Access.
  {
    feature: 'site smoke check through Cloudflare Access',
    names: ['CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET'],
    skipIn: ['production'],
  },
  // W17, W18: SMS by Termii or Twilio.
  SMS_FEATURE,
  // W19: Expo enhanced push security (push still sends).
  { feature: 'Expo push access token', names: ['EXPO_PUSH_ACCESS_TOKEN'] },
  // W24: the translation snapshot integrity check.
  { feature: 'translation snapshot check', names: ['R2_BUCKET_I18N_SNAPSHOTS'] },
  // W25, W26: store and web billing sync.
  { feature: 'RevenueCat billing sync', names: ['REVENUECAT_SECRET_API_KEY'] },
  { feature: 'Flutterwave billing sync', names: ['FLUTTERWAVE_SECRET_KEY'] },
  // W30: error reporting.
  { feature: 'error reporting', names: ['SENTRY_DSN_WORKER'] },
  // Not listed (coordinator, 28 Dec 2026): ERASURE_LOG_HMAC_KEY_PREVIOUS (W31), which is set
  // only during a key rotation, so its line would fire always.
];

const isSet = (value: string | undefined): boolean => (value?.trim() ?? '') !== '';

/** The line for one feature, or null while it is on. */
const offLine = (
  appEnv: string,
  feature: OptionalFeature,
  source: Record<string, string | undefined>,
): { message: string; fields: { missing: string[] } } | null => {
  if (feature.skipIn?.includes(appEnv)) return null;
  const unset = (names: readonly string[]) => names.filter((name) => !isSet(source[name]));
  if ('names' in feature) {
    const missing = unset(feature.names);
    return missing.length === 0
      ? null
      : { message: `${feature.feature} off: ${missing.join(', ')} not set`, fields: { missing } };
  }
  const vendors = feature.anyOf.filter(({ skipIn }) => !skipIn?.includes(appEnv));
  if (vendors.some(({ names }) => unset(names).length === 0)) return null;
  const missing = [...new Set(vendors.flatMap(({ names }) => unset(names)))];
  return { message: `${feature.feature} off: no vendor configured`, fields: { missing } };
};

/** The warn lines for `features` (empty on local): one per feature that is off. */
export const offFeatureLines = (
  appEnv: string,
  features: readonly OptionalFeature[],
  source: Record<string, string | undefined>,
): { message: string; fields: { missing: string[] } }[] => {
  if (appEnv === 'local') return [];
  return features.flatMap((feature) => {
    const line = offLine(appEnv, feature, source);
    return line ? [line] : [];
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
