// P-1163 (TRX-937): optional settings that switch a feature off when unset say so once at start,
// outside local, as "<feature> off: <NAME> not set" with `missing: [names]`. Names only: never a
// value, a prefix or a length. Features that already warn in this shape at start (the messaging
// and billing webhooks, the evidence token, phone sign-in in production) are not listed here. The
// worker keeps its own copy (apps never import each other). /ready and /health never list these.

/** A feature that is off while any of its settings is unset (blank counts as unset). */
export interface OptionalFeature {
  readonly feature: string;
  readonly names: readonly string[];
}

/** The API's optional features: survey P-1161 rows (b) and (c), and A13-A16. */
export const API_OPTIONAL_FEATURES: readonly OptionalFeature[] = [
  // A13-A16: each route answers 503 without its secret.
  { feature: 'website content export', names: ['CMS_BUILD_TOKEN'] },
  { feature: 'CMS preview links', names: ['CMS_PREVIEW_SECRET'] },
  { feature: 'website forms', names: ['PUBLIC_FORM_TOKEN_KEY'] },
  { feature: 'redirect counts', names: ['REDIRECT_EVENTS_SECRET'] },
  // A11: the API's Termii SMS sender (its webhook warns with the messaging webhooks).
  { feature: 'Termii SMS', names: ['TERMII_API_KEY', 'TERMII_SENDER_ID', 'TERMII_BASE_URL'] },
  // A19: web checkout (the Flutterwave webhook warns in registerBillingWebhooks).
  { feature: 'web checkout', names: ['FLUTTERWAVE_SECRET_KEY', 'BILLING_WEB_URL'] },
  // A21: tracing and error reporting.
  { feature: 'error reporting', names: ['SENTRY_DSN_API'] },
  // A23: the city from the edge's `cf-ipcity` header (GAP-MOD03-90).
  { feature: 'city from the edge', names: ['TRUST_EDGE_CITY_HEADER'] },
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
