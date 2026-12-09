import type { FlagRow } from './flags';
import type { LanguageRow, WebMaintenanceWindow } from './site-config';
import type { RemoteConfigRow } from './remote-config';

/** The database: the source of truth for config and flags. */
export interface ConfigSource {
  loadRemoteConfig(): Promise<RemoteConfigRow[]>;
  loadFlags(): Promise<FlagRow[]>;
  /** The member's `feature_flag_overrides`: flag key → enabled. */
  loadOverrides(userId: string): Promise<Map<string, boolean>>;
}

/**
 * The shared cache, `cfg:remote` and `cfg:flags` [1MM-STD-12 §7.2]. A read returns null on a
 * miss. Either call may reject (Redis down or slow); the reader then uses the database.
 */
export interface ConfigCache {
  readRemoteConfig(): Promise<RemoteConfigRow[] | null>;
  writeRemoteConfig(rows: readonly RemoteConfigRow[]): Promise<void>;
  readFlags(): Promise<FlagRow[] | null>;
  writeFlags(rows: readonly FlagRow[]): Promise<void>;
}

/** What the website's config reads [SQL]: settings by key, live `web` windows, languages. */
export interface SiteConfigSource {
  /** `site_settings` values for these keys; a missing key is absent from the map. */
  loadSiteSettings(keys: readonly string[]): Promise<Map<string, unknown>>;
  /** Windows of kind `maintenance` for platform `web` active at `now` (plan §4.3 rule 11). */
  loadActiveWebMaintenance(now: Date): Promise<WebMaintenanceWindow[]>;
  loadLanguages(): Promise<LanguageRow[]>;
}
