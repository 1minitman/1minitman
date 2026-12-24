import { z } from '@hono/zod-openapi';
import { APP_LOCALES, AppLocaleSchema, IsoCountrySchema } from './primitives';

// The config bootstrap (MOD-02-API-02): `GET /v1/config`, the first call every client makes
// (TRX-035; MOD-02 plan §4.1 and rules 1, 2, 8–11; TRX-128 for flags; TRX-132).

export const CONFIG_PLATFORMS = ['ios', 'android', 'web'] as const;

/**
 * The OB1 states. `os_unsupported` is the fourth, the owner's decision on GAP-MOD02-13 (a): the
 * update is required, but the device's system is below the build's `min_os_version`, so it
 * cannot be installed (TRX-132).
 */
export const UPDATE_STATES = ['none', 'recommended', 'required', 'os_unsupported'] as const;

/** `maintenance_kind_t` [SQL]. */
export const MAINTENANCE_KINDS = [
  'required_update',
  'recommended_update',
  'maintenance',
  'offline_banner',
] as const;

/** `MAJOR.MINOR.PATCH` in numbers, as TRX-128 compares app versions. */
export const APP_VERSION_PATTERN =
  /^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})$/;

/**
 * The device's system version: on iOS `major[.minor[.patch]]`, on Android the API level as a
 * whole number (the forms of `app_versions.min_os_version`, TRX-127).
 */
export const OS_VERSION_PATTERN = /^[0-9]{1,3}(\.[0-9]{1,3}){0,2}$/;

export const ConfigQuerySchema = z.object({
  platform: z.enum(CONFIG_PLATFORMS),
  version: z.string().regex(APP_VERSION_PATTERN, 'Expected MAJOR.MINOR.PATCH'),
  os_version: z.string().regex(OS_VERSION_PATTERN, 'Expected a system version').optional(),
});

export const ConfigUpdateSchema = z
  .object({
    state: z.enum(UPDATE_STATES),
    min_supported: z.string().nullable(),
    latest: z.string().nullable(),
    store_url: z.string().nullable(),
    download_mb: z.number().nonnegative().nullable(),
    min_os_version: z.string().nullable(),
    release_notes_key: z.string().nullable(),
    runtime_version: z.string().nullable(),
  })
  .openapi('ConfigUpdate');

export const ConfigMaintenanceSchema = z
  .object({
    active: z.literal(true),
    kind: z.enum(MAINTENANCE_KINDS),
    read_only: z.boolean(),
    message_key: z.string(),
    until: z.iso.datetime().nullable(),
    status_page_url: z.string().nullable(),
  })
  .openapi('ConfigMaintenance');

/**
 * The public OAuth client ids a browser needs to start Google or Apple sign-in
 * (MOD-03-API-followup-oauth-public-ids, TRX-171): the API's own audience values, so they change
 * per environment without a rebuild. Null when unset; the web app then hides that button.
 */
export const ConfigOAuthSchema = z
  .object({
    google_web_client_id: z.string().nullable(),
    apple_services_id: z.string().nullable(),
  })
  .openapi('ConfigOAuth');

/**
 * The sign-in methods a client may offer besides e-mail (MOD-03-API-followup-phone-signin-offered,
 * TRX-194): `phone` is true only where phone sign-in can work, with an SMS sender wired and no
 * block (production refuses it until a SIM-swap vendor answers, GAP-MOD03-77). A client shows
 * "Continue with phone number" only when it is true (GAP-MOD03-99).
 */
export const ConfigSignInSchema = z.object({ phone: z.boolean() }).openapi('ConfigSignIn');

export const ConfigBootstrapSchema = z
  .object({
    update: ConfigUpdateSchema,
    maintenance: ConfigMaintenanceSchema.nullable(),
    config: z.record(z.string(), z.unknown()),
    flags: z.record(z.string(), z.boolean()),
    locales: z.array(z.object({ code: AppLocaleSchema, native_name: z.string() })),
    countries: z.array(
      z.object({
        iso2: IsoCountrySchema,
        name_key: z.string(),
        dial_code: z.string(),
        default_locale: AppLocaleSchema,
        /**
         * MOD-13 rule 21 (P-0851): the country's emergency number from `countries`; null when none
         * is recorded, and then the client shows none.
         */
        emergency_number: z.string().nullable(),
        /**
         * Whether an admin confirmed the number from an official source (AD-33): when false the
         * client shows it flagged "Not confirmed" (rule 21). Always false with no number.
         */
        emergency_number_verified: z.boolean(),
        /**
         * P-0916 (TRX-691, GAP-MOD10-109): `countries.allows_international`, whether members in
         * this country may use international discovery.
         */
        allows_international: z.boolean(),
        /** `countries.is_launch_market`: whether the country is a launch market. */
        is_launch_market: z.boolean(),
        /**
         * `countries.default_market_status` ([WEB W18], OD-09): the market status of a city of this
         * country that is not in the city list; null when none is set.
         */
        default_market_status: z.enum(['beta', 'waitlist']).nullable(),
      }),
    ),
    i18n: z.object(
      Object.fromEntries(APP_LOCALES.map((locale) => [locale, z.number().int().nonnegative()])) as {
        [L in (typeof APP_LOCALES)[number]]: z.ZodNumber;
      },
    ),
    contacts: z.record(z.string(), z.string()),
    oauth: ConfigOAuthSchema,
    sign_in: ConfigSignInSchema,
  })
  .openapi('ConfigBootstrap');
export type ConfigBootstrap = z.infer<typeof ConfigBootstrapSchema>;
