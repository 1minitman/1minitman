import type { Database } from '@1minitman/db';
import { featureFlagOverrides, featureFlags, remoteConfig } from '@1minitman/db/schema';
import { eq } from 'drizzle-orm';
import type { FlagRow } from '../domain/flags';
import type { ConfigSource } from '../domain/ports';
import type { RemoteConfigRow } from '../domain/remote-config';

/** Reads `remote_config`, `feature_flags` and `feature_flag_overrides` [SQL]. */
export const createPostgresConfigSource = (database: Database): ConfigSource => ({
  async loadRemoteConfig(): Promise<RemoteConfigRow[]> {
    return database.db
      .select({
        key: remoteConfig.key,
        value: remoteConfig.value,
        valueType: remoteConfig.valueType,
        isPublic: remoteConfig.isPublic,
      })
      .from(remoteConfig);
  },
  async loadFlags(): Promise<FlagRow[]> {
    return database.db
      .select({
        key: featureFlags.key,
        enabled: featureFlags.enabled,
        rolloutPercent: featureFlags.rolloutPercent,
        rules: featureFlags.rules,
        isKillSwitch: featureFlags.isKillSwitch,
      })
      .from(featureFlags);
  },
  async loadOverrides(userId) {
    const rows = await database.db
      .select({ key: featureFlagOverrides.flagKey, enabled: featureFlagOverrides.enabled })
      .from(featureFlagOverrides)
      .where(eq(featureFlagOverrides.userId, userId));
    return new Map(rows.map((row) => [row.key, row.enabled]));
  },
});
