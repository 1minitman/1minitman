import { z } from 'zod';
import { isHttpsUrl, LinkTargetSchema } from './cms-blocks';
import { boundedText } from './text';

/*
 * `site_settings` values (MOD-15-API-01, P-0570; TRX-355): one schema per key of the CHECK [SQL],
 * validated by the admin API on every change (A28, through the approval path). Shapes come from
 * [WEB §6.2] and the modules that read each key (cited per key), and accept the values 0001 seeds.
 * Text a visitor reads is stored per locale (`{"en": …, "pcm": …, "fr": …}`), `en` required
 * ([WEB §6.4] rule 1). Keys whose shape no source gives (GAP-MOD15-20) are refused on write.
 */

/** The app and website locales [SQL] `app_locale`. */
export const CMS_LOCALES = ['en', 'pcm', 'fr'] as const;

/** Locale → text, `en` required; each text bounded as its field says. */
export const localised = (max?: number) =>
  z
    .partialRecord(
      z.enum(CMS_LOCALES),
      boundedText({ min: 1, ...(max !== undefined ? { max } : {}) }),
    )
    .refine((value) => value.en !== undefined, { message: 'English (en) is required' });

const Https = z.string().refine(isHttpsUrl, { message: 'An https URL' });
const IsoCountry = z.string().regex(/^[A-Z]{2}$/);
const Email = z.email();

// [WEB W01] navigation.header, [WEB W02] navigation.footer (the legal line lives here, TRX-024).
const Navigation = z.strictObject({
  header: z.strictObject({
    items: z.array(z.strictObject({ label: localised(20), target: LinkTargetSchema })).min(1),
    cta_label: localised(),
    show_open_app: z.boolean().default(false),
  }),
  footer: z.strictObject({
    groups: z
      .array(
        z.strictObject({
          title: localised(),
          links: z.array(z.strictObject({ label: localised(), target: LinkTargetSchema })).min(1),
        }),
      )
      .min(1),
    legal_line: localised(),
  }),
});

// [WEB W02] socials: only networks with a confirmed URL are stored.
export const CMS_SOCIAL_NETWORKS = [
  'instagram',
  'tiktok',
  'x',
  'facebook',
  'linkedin',
  'youtube',
  'whatsapp_channel',
] as const;
const Socials = z.array(
  z.strictObject({
    network: z.enum(CMS_SOCIAL_NETWORKS),
    url: Https,
    label: localised().optional(),
  }),
);

// [WEB W07] app, with the seeded `min_os` and `qr_target` [SQL].
const StoreStatus = z.enum(['live', 'coming_soon', 'unavailable']);
const App = z.strictObject({
  ios: z.strictObject({
    status: StoreStatus,
    app_store_id: z.string().nullable(),
    url: Https.nullable(),
    provider_token: z.string().nullable(),
  }),
  android: z.strictObject({
    status: StoreStatus,
    package_name: z.string().nullable(),
    url: Https.nullable(),
  }),
  countries_available: z.array(IsoCountry),
  min_os: z.strictObject({ ios: z.string().nullable(), android: z.string().nullable() }),
  cta_label: localised().nullable(),
  badge_assets: z.record(z.string(), z.unknown()),
  qr_target: z.string().nullable(),
});

// [WEB W06] banner: when enabled, it has an id, a kind and a message.
const Banner = z
  .strictObject({
    enabled: z.boolean(),
    id: z.string().min(1).optional(),
    kind: z.enum(['info', 'offer', 'maintenance', 'incident']).optional(),
    message: localised(120).optional(),
    link_label: localised().optional(),
    link_target: LinkTargetSchema.optional(),
    starts_at: z.iso.datetime({ offset: true }).optional(),
    ends_at: z.iso.datetime({ offset: true }).optional(),
    dismissible: z.boolean().default(true),
  })
  .refine((v) => !v.enabled || (v.id && v.kind && v.message), {
    message: 'An enabled banner has an id, a kind and a message',
    path: ['message'],
  })
  .refine((v) => v.kind !== 'incident' || v.dismissible === false, {
    message: 'An incident banner cannot be dismissed',
    path: ['dismissible'],
  });

// [WEB W06] maintenance, with `exempt_forms` [SQL] (the safety report stays open, OD-32).
const Maintenance = z.strictObject({
  enabled: z.boolean(),
  message: localised().nullable(),
  until: z.iso.datetime({ offset: true }).nullable(),
  status_url: Https.nullable(),
  exempt_forms: z.array(z.string().min(1)),
});

// [WEB W03] consent, with the seeded `locked` and `storage` [SQL].
const Consent = z.strictObject({
  banner_title: localised(40).optional(),
  banner_body: localised(240).optional(),
  policy_version: z
    .string()
    .regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/)
    .nullable(),
  cookie_lifetime_days: z.int().min(1).default(180),
  categories: z
    .array(
      z.strictObject({
        key: z.enum(['necessary', 'analytics', 'marketing']),
        title: localised().optional(),
        description: localised().optional(),
        locked: z.boolean().optional(),
        vendors: z
          .array(
            z.strictObject({
              name: z.string().min(1),
              purpose: localised().optional(),
              retention: z.string().min(1),
              privacy_url: Https.optional(),
            }),
          )
          .optional(),
        storage: z
          .array(
            z.strictObject({
              name: z.string().min(1),
              lifetime: z.string().min(1).optional(),
              type: z.string().min(1).optional(),
            }),
          )
          .optional(),
      }),
    )
    .min(1),
});

// TRX-024: `locales` stays a list of codes.
const Locales = z.array(z.enum(CMS_LOCALES)).min(1);

// [WEB §6.2] company_facts: shown only with a source, a date and an approver.
const CompanyFacts = z.array(
  z.strictObject({
    label: localised(),
    value: z.string().min(1),
    source: z.string().min(1),
    as_of: z.iso.date(),
    approver: z.string().min(1),
  }),
);

// [WEB §6.2] emergency_numbers: the website's text about each country's emergency line. TRX-022
// makes `countries` the number's only source (`emergency_number`, verified by `config.markets`;
// the content export carries both), so P-1429 (TRX-1204, GAP-MOD15-08; migration 0380) takes the
// number and its verification out of this setting: an entry naming them is refused.
const EmergencyNumbers = z.array(
  z.strictObject({
    country: IsoCountry,
    service: localised().optional(),
    notes: localised().optional(),
  }),
);

// [WEB §6.2] feature_flags.
const FeatureFlags = z.strictObject({
  calls_announced: z.boolean(),
  interest_tiles: z.boolean(),
  circle: z.boolean(),
  stories: z.boolean(),
  press: z.boolean(),
  offer: z.boolean(),
});

// [WEB §6.2] analytics (PostHog, OD-06).
const Analytics = z.strictObject({
  vendor: z.literal('posthog'),
  site_id: z.string().nullable(),
  region: z.string().min(1).optional(),
});

// [WEB §6.2] contacts.
const Contacts = z.strictObject({
  help: Email,
  press: Email,
  careers: Email,
  investors: Email,
  privacy: Email,
  security: Email,
});

/** The keys an editor may change, with their value schema. */
export const CMS_SETTINGS_SCHEMAS = {
  navigation: Navigation,
  socials: Socials,
  app: App,
  banner: Banner,
  maintenance: Maintenance,
  offline_message: localised(),
  consent: Consent,
  locales: Locales,
  company_facts: CompanyFacts,
  support_reply_times: localised(),
  emergency_numbers: EmergencyNumbers,
  feature_flags: FeatureFlags,
  analytics: Analytics,
  contacts: Contacts,
} as const;

export type CmsSettingsKey = keyof typeof CMS_SETTINGS_SCHEMAS;

/** Keys whose shape no source gives (GAP-MOD15-20): refused on write until sourced. */
export const CMS_UNDEFINED_SETTINGS_KEYS = ['markets_default_order', 'family'] as const;

export type CmsSettingsCheck =
  | { ok: true; value: unknown }
  | {
      ok: false;
      reason: 'unknown_key' | 'key_not_defined' | 'invalid';
      issues?: z.core.$ZodIssue[];
    };

/** Validates a settings value for a change; answers the parsed value or why it is refused. */
export const checkSettingsValue = (key: string, value: unknown): CmsSettingsCheck => {
  if ((CMS_UNDEFINED_SETTINGS_KEYS as readonly string[]).includes(key)) {
    return { ok: false, reason: 'key_not_defined' };
  }
  if (!Object.hasOwn(CMS_SETTINGS_SCHEMAS, key)) return { ok: false, reason: 'unknown_key' };
  const parsed = CMS_SETTINGS_SCHEMAS[key as CmsSettingsKey].safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, reason: 'invalid', issues: parsed.error.issues };
};

/** The settings schemas as JSON Schema, for the admin form generator and the build. */
export const cmsSettingsJsonSchemas = (): Record<CmsSettingsKey, unknown> =>
  Object.fromEntries(
    (Object.keys(CMS_SETTINGS_SCHEMAS) as CmsSettingsKey[]).map((key) => [
      key,
      z.toJSONSchema(CMS_SETTINGS_SCHEMAS[key], { io: 'input', unrepresentable: 'any' }),
    ]),
  ) as Record<CmsSettingsKey, unknown>;
