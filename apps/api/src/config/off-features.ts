// P-1163 (TRX-937): optional settings that switch a feature off when unset say so once at start,
// outside local, as "<feature> off: <NAME> not set" with `missing: [names]`. Names only: never a
// value, a prefix or a length. Features that already warn in this shape at start (the messaging
// and billing webhooks, the evidence token, phone sign-in in production) are not listed here. The
// worker keeps its own copy (apps never import each other). /ready and /health never list these.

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

/** The API's optional features: survey P-1161 rows (b) and (c), and A13-A16. */
export const API_OPTIONAL_FEATURES: readonly OptionalFeature[] = [
  // A13-A16: each route answers 503 without its secret.
  { feature: 'website content export', names: ['CMS_BUILD_TOKEN'] },
  { feature: 'CMS preview links', names: ['CMS_PREVIEW_SECRET'] },
  { feature: 'website forms', names: ['PUBLIC_FORM_TOKEN_KEY'] },
  { feature: 'redirect counts', names: ['REDIRECT_EVENTS_SECRET'] },
  // A11: the API's SMS sender, Termii or Twilio (the Termii webhook warns with the messaging
  // webhooks).
  SMS_FEATURE,
  // A19: web checkout (the Flutterwave webhook warns in registerBillingWebhooks).
  { feature: 'web checkout', names: ['FLUTTERWAVE_SECRET_KEY', 'BILLING_WEB_URL'] },
  // A21: tracing and error reporting.
  { feature: 'error reporting', names: ['SENTRY_DSN_API'] },
  // Not listed (coordinator, 28 Dec 2026): TRUST_EDGE_CITY_HEADER (A23) stays `false` on purpose
  // until the zone's visitor location headers are checked (GAP-MOD03-90), so its line would fire
  // always.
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
