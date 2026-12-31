import type { RemoteConfigKey, RemoteConfigValue } from '@1minitman/db';
import { errorLabel, type Logger } from '../../../platform/logger';
import { evaluateFlag, type FlagCaller } from '../domain/flags';
import type { ConfigCache, ConfigSource } from '../domain/ports';
import {
  hasDeclaredType,
  publicConfig,
  valueIfSet,
  type RemoteConfigRow,
} from '../domain/remote-config';

export interface RemoteConfigReader {
  /** The key's typed value, or null when it is not set (MOD-02 rule 2). */
  get<K extends RemoteConfigKey>(key: K): Promise<RemoteConfigValue<K>>;
  /** The key's value, or `fallback` (the documented safe default) when it is not set. */
  getOr<K extends RemoteConfigKey>(
    key: K,
    fallback: NonNullable<RemoteConfigValue<K>>,
  ): Promise<NonNullable<RemoteConfigValue<K>>>;
  /** The public keys that are set, for `GET /v1/config` (rules 1 and 2). */
  publicValues(): Promise<Record<string, unknown>>;
}

export interface FlagReader {
  /** Every flag, evaluated for the caller: key → on. */
  evaluate(caller: FlagCaller): Promise<Record<string, boolean>>;
  isOn(key: string, caller: FlagCaller): Promise<boolean>;
}

export interface PlatformConfig {
  remoteConfig: RemoteConfigReader;
  flags: FlagReader;
}

export interface PlatformConfigDeps {
  source: ConfigSource;
  cache: ConfigCache;
  logger: Logger;
}

/**
 * The config domain (MOD-02-API-01). Values come from the shared cache, or from the database
 * when the cache misses, fails or is slow: a config read never fails because Redis is down
 * (plan §9). A database read refills the cache; a refill that fails is logged and ignored. The
 * cache's 60 s life bounds how long a change takes to reach every instance (rule 3) until the
 * pub/sub drop of §4.2 (`MOD-02-API-05`, `-06`) makes it sooner.
 */
export const createPlatformConfig = ({
  source,
  cache,
  logger,
}: PlatformConfigDeps): PlatformConfig => {
  const cached = async <T>(
    what: string,
    read: () => Promise<T[] | null>,
    load: () => Promise<T[]>,
    write: (rows: readonly T[]) => Promise<void>,
  ): Promise<T[]> => {
    try {
      const hit = await read();
      if (hit) return hit;
    } catch (error) {
      logger.warn('config cache read failed; reading the database', {
        what,
        error: errorLabel(error),
      });
    }
    const rows = await load();
    write(rows).catch((error: unknown) =>
      logger.warn('config cache refill failed', { what, error: errorLabel(error) }),
    );
    return rows;
  };

  const remoteRows = async (): Promise<Map<string, RemoteConfigRow>> => {
    const rows = await cached(
      'remote_config',
      () => cache.readRemoteConfig(),
      () => source.loadRemoteConfig(),
      (all) => cache.writeRemoteConfig(all),
    );
    return new Map(rows.map((row) => [row.key, row]));
  };

  const usable = (row: RemoteConfigRow | undefined): unknown => {
    if (!row) return null;
    if (row.value !== null && !hasDeclaredType(row)) {
      logger.warn('remote_config value does not match its value_type; treated as not set', {
        key: row.key,
        valueType: row.valueType,
      });
    }
    return valueIfSet(row);
  };

  const remoteConfig: RemoteConfigReader = {
    async get<K extends RemoteConfigKey>(key: K) {
      return usable((await remoteRows()).get(key)) as RemoteConfigValue<K>;
    },
    async getOr<K extends RemoteConfigKey>(key: K, fallback: NonNullable<RemoteConfigValue<K>>) {
      const value = usable((await remoteRows()).get(key));
      return (value ?? fallback) as NonNullable<RemoteConfigValue<K>>;
    },
    async publicValues() {
      return publicConfig([...(await remoteRows()).values()]);
    },
  };

  const evaluate = async (caller: FlagCaller): Promise<Record<string, boolean>> => {
    const [flags, overrides] = await Promise.all([
      cached(
        'feature_flags',
        () => cache.readFlags(),
        () => source.loadFlags(),
        (all) => cache.writeFlags(all),
      ),
      caller.userId === undefined
        ? Promise.resolve(new Map<string, boolean>())
        : source.loadOverrides(caller.userId),
    ]);
    const out: Record<string, boolean> = {};
    for (const flag of flags) {
      const outcome = evaluateFlag(flag, caller, overrides.get(flag.key));
      if (outcome.invalidRules) {
        logger.warn('feature flag rules are not the agreed shape; the flag is off', {
          key: flag.key,
        });
      }
      out[flag.key] = outcome.on;
    }
    return out;
  };

  return {
    remoteConfig,
    flags: {
      evaluate,
      async isOn(key, caller) {
        return (await evaluate(caller))[key] ?? false;
      },
    },
  };
};
