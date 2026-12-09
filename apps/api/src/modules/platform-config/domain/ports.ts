import type { FlagRow } from './flags';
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
