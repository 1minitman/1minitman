import {
  activeMaintenance,
  updateState,
  type AppVersionRow,
  type MaintenanceWindowRow,
} from '../domain/bootstrap';
import type { FlagCaller, Platform } from '../domain/flags';
import type { PlatformConfig } from './platform-config';

// `GET /v1/config` (MOD-02-API-02; TRX-035, TRX-132): the first call every client makes, before
// sign-in and consent.

export type Locale = 'en' | 'pcm' | 'fr';
const LOCALES: readonly Locale[] = ['en', 'pcm', 'fr'];

/** What the bootstrap reads besides remote config and flags. */
export interface BootstrapSource {
  /** The `app_versions` row in effect: the newest with `effective_at ≤ now`, or null. */
  currentAppVersion(platform: 'ios' | 'android', now: Date): Promise<AppVersionRow | null>;
  /** Windows that may be active at `now` (not cancelled, started, not ended). */
  maintenanceWindows(now: Date): Promise<MaintenanceWindowRow[]>;
  /** `languages` where `is_app_locale` and `is_active`, by popularity. */
  appLanguages(): Promise<{ code: string; nativeName: string }[]>;
  countries(): Promise<
    {
      iso2: string;
      nameKey: string;
      dialCode: string;
      defaultLocale: Locale;
      /** MOD-13 rule 21 (P-0851): null when none is recorded. */
      emergencyNumber: string | null;
      /** `emergency_number_verified_at` is set (AD-33). */
      emergencyNumberVerified: boolean;
      /** P-0916 (TRX-691): `countries.allows_international`, `is_launch_market`, `default_market_status`. */
      allowsInternational: boolean;
      isLaunchMarket: boolean;
      defaultMarketStatus: 'beta' | 'waitlist' | null;
    }[]
  >;
  /** `site_settings.contacts`: the public mailboxes. */
  contacts(): Promise<Record<string, string>>;
}

/**
 * The published catalogue version of each locale (`i18n_publishes`, TRX-082): 0 before the first
 * publish. A port, because the translations module owns that table (MOD-02-API-08).
 */
export type CatalogueVersions = () => Promise<Record<Locale, number>>;

export const NO_PUBLISHES: CatalogueVersions = () => Promise.resolve({ en: 0, pcm: 0, fr: 0 });

export interface BootstrapQuery {
  platform: Platform;
  version: string;
  osVersion?: string;
}

const iso = (date: Date | null) => (date ? date.toISOString() : null);

/**
 * The public OAuth client ids (TRX-171): the audiences the API already checks Google and Apple id
 * tokens against (`GOOGLE_OAUTH_WEB_CLIENT_ID`, `APPLE_SERVICES_ID`). A client id is public by
 * design; an empty one is null.
 */
export interface OAuthClientIds {
  googleWeb?: string | undefined;
  appleServices?: string | undefined;
}

const orNull = (value: string | undefined) => (value ? value : null);

/** `sign_in` in the bootstrap (TRX-194): whether P1 is offered. */
export interface SignInMethods {
  phone: boolean;
}

export const createConfigBootstrap = (deps: {
  config: PlatformConfig;
  source: BootstrapSource;
  catalogueVersions: CatalogueVersions;
  oauthClientIds?: OAuthClientIds;
  /**
   * The sign-in methods a client may offer besides e-mail (GAP-MOD03-99): phone sign-in only where
   * the phone module says it can work. Asked on every call; absent, phone reads false.
   */
  signInMethods?: () => SignInMethods;
  now?: () => Date;
}) => {
  const now = deps.now ?? (() => new Date());
  const { config, source } = deps;

  return async (query: BootstrapQuery) => {
    const at = now();
    // Until MOD-03 verifies member tokens, every caller is evaluated as signed out (TRX-128 (3)).
    const caller: FlagCaller = { platform: query.platform, appVersion: query.version };
    const [row, windows, publicConfig, flags, languages, countries, contacts, i18n] =
      await Promise.all([
        query.platform === 'web'
          ? Promise.resolve(null)
          : source.currentAppVersion(query.platform, at),
        source.maintenanceWindows(at),
        config.remoteConfig.publicValues(),
        config.flags.evaluate(caller),
        source.appLanguages(),
        source.countries(),
        source.contacts(),
        deps.catalogueVersions(),
      ]);

    const state = updateState({
      platform: query.platform,
      version: query.version,
      ...(query.osVersion !== undefined ? { osVersion: query.osVersion } : {}),
      row,
    });
    const window = activeMaintenance(windows, query.platform, at);

    return {
      update: {
        state,
        min_supported: row?.minSupported ?? null,
        latest: row?.latest ?? null,
        store_url: row?.storeUrl ?? null,
        download_mb: row?.downloadMb ?? null,
        min_os_version: row?.minOsVersion ?? null,
        release_notes_key: row?.releaseNotesKey ?? null,
        runtime_version: row?.runtimeVersion ?? null,
      },
      maintenance: window
        ? {
            active: true as const,
            kind: window.kind,
            read_only: window.anyReadOnly,
            message_key: window.messageKey,
            until: iso(window.endsAt),
            status_page_url: window.statusPageUrl,
          }
        : null,
      config: publicConfig,
      flags,
      // DEC-011 (a): an app locale is offered when `is_app_locale` and its flag `locale.<code>`
      // is on; English always is.
      locales: languages
        .filter(
          (language): language is { code: Locale; nativeName: string } =>
            (LOCALES as readonly string[]).includes(language.code) &&
            (language.code === 'en' || flags[`locale.${language.code}`] === true),
        )
        .map((language) => ({ code: language.code, native_name: language.nativeName })),
      countries: countries.map((country) => ({
        iso2: country.iso2,
        name_key: country.nameKey,
        dial_code: country.dialCode,
        default_locale: country.defaultLocale,
        // MOD-13 rule 21 (P-0851): none when null, flagged when not confirmed.
        emergency_number: country.emergencyNumber,
        emergency_number_verified:
          country.emergencyNumber !== null && country.emergencyNumberVerified,
        // P-0916 (TRX-691, GAP-MOD10-109): the stored market columns, unchanged.
        allows_international: country.allowsInternational,
        is_launch_market: country.isLaunchMarket,
        default_market_status: country.defaultMarketStatus,
      })),
      i18n,
      contacts,
      oauth: {
        google_web_client_id: orNull(deps.oauthClientIds?.googleWeb),
        apple_services_id: orNull(deps.oauthClientIds?.appleServices),
      },
      sign_in: { phone: deps.signInMethods?.().phone ?? false },
    };
  };
};

export type ConfigBootstrapReader = ReturnType<typeof createConfigBootstrap>;
