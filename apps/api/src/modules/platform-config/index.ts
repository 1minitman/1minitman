// Public face of the module: other code imports from here, never from inner folders.
// MOD-02-API-01: the config domain. The remote-config reader with the `cfg:*` cache, JSON null as
// "not set", the public filter, and the flag evaluator (GAP-MOD02-14). API-02 adds `GET /v1/config`.
import type { RedisClient } from 'bun';
import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import {
  createConfigBootstrap,
  NO_PUBLISHES,
  type CatalogueVersions,
  type ConfigBootstrapReader,
} from './application/bootstrap';
import { createPlatformConfig, type PlatformConfig } from './application/platform-config';
import { createPostgresBootstrapSource } from './infrastructure/postgres-bootstrap-source';
import { createPostgresConfigSource } from './infrastructure/postgres-config-source';
import { createRedisConfigCache } from './infrastructure/redis-config-cache';

export {
  createConfigBootstrap,
  NO_PUBLISHES,
  type BootstrapSource,
  type CatalogueVersions,
  type ConfigBootstrapReader,
} from './application/bootstrap';
export {
  activeMaintenance,
  isOsBelow,
  isWindowActive,
  parseOsVersion,
  updateState,
  type AppVersionRow,
  type MaintenanceWindowRow,
  type UpdateState,
} from './domain/bootstrap';
export { mountConfigRoute, unwiredConfigBootstrap } from './http/routes';
export { createPostgresBootstrapSource } from './infrastructure/postgres-bootstrap-source';
export type { FlagReader, PlatformConfig, RemoteConfigReader } from './application/platform-config';
export { createPlatformConfig } from './application/platform-config';
export {
  evaluateFlag,
  MEMBER_ROLES,
  parseFlagRules,
  parseVersion,
  PLATFORMS,
  rolloutBucket,
  type FlagCaller,
  type FlagRow,
  type FlagRules,
  type MemberRole,
  type Platform,
} from './domain/flags';
export type { ConfigCache, ConfigSource } from './domain/ports';
export { publicConfig, valueIfSet, type RemoteConfigRow } from './domain/remote-config';
export { createPostgresConfigSource } from './infrastructure/postgres-config-source';
export {
  CONFIG_CACHE_TIMEOUT_MS,
  CONFIG_CACHE_TTL_SECONDS,
  createRedisConfigCache,
  FLAGS_CACHE_KEY,
  REMOTE_CONFIG_CACHE_KEY,
} from './infrastructure/redis-config-cache';

// MOD-02-API-05: the admin config endpoints (GAP-MOD02-18 to GAP-MOD02-22, TRX-133).
export {
  compareVersions,
  flagPatchKind,
  isWindowInForce,
  PREVIEW_WINDOW_DAYS,
  remoteValueProblem,
  versionPreview,
} from './domain/config-admin';
export {
  CONFIG_CHANGED_EVENT,
  createConfigAdminRepository,
  FLAG_KILL_NOTIFICATION,
  type ConfigAdminRepository,
} from './infrastructure/config-admin-repository';
export {
  flagCreateExecutor,
  flagUpdateExecutor,
  maintenanceStartExecutor,
  registerConfigExecutors,
  REMOTE_CONFIG_PERMISSIONS,
  remoteUpdateAction,
  remoteUpdateExecutor,
} from './infrastructure/config-executors';
export { mountConfigAdminRoutes, type ConfigAdminDeps } from './http/admin-routes';
// MOD-02-API-06: rate limits, markets, vendors, webhook health and jobs.
export { mountPlatformAdminRoutes, type PlatformAdminDeps } from './http/platform-routes';
export {
  createPlatformAdminRepository,
  QueueUnavailableError,
  type PlatformAdminRepository,
} from './infrastructure/platform-admin-repository';
export {
  registerPlatformExecutors,
  VENDOR_ROTATE_NOTIFICATION,
  type PolicyPublisher,
} from './infrastructure/platform-executors';

/** Builds the module on the member database login and the shared Redis. */
export const createPlatformConfigModule = (deps: {
  database: Database;
  redis: RedisClient;
  logger: Logger;
}): PlatformConfig =>
  createPlatformConfig({
    source: createPostgresConfigSource(deps.database),
    cache: createRedisConfigCache(deps.redis),
    logger: deps.logger,
  });

/**
 * `GET /v1/config` on the member login (MOD-02-API-02). `catalogueVersions` comes from the
 * translations module once it is wired (MOD-02-API-08); until then every locale reads 0.
 */
export const createConfigBootstrapModule = (deps: {
  database: Database;
  config: PlatformConfig;
  catalogueVersions?: CatalogueVersions;
}): ConfigBootstrapReader =>
  createConfigBootstrap({
    config: deps.config,
    source: createPostgresBootstrapSource(deps.database),
    catalogueVersions: deps.catalogueVersions ?? NO_PUBLISHES,
  });
