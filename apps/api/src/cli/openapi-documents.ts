import { createTestNotifications } from '../modules/notifications';
import { SURFACE_NAMES, type SurfaceName } from '@1minitman/contracts';
import { buildOpenApiDocument, type AppDeps } from '../app';
import { buildAdminPlannedDocument } from '../surfaces/admin-planned';
import { denyAllAuth } from '../platform/auth';
import { createMemoryIdempotencyStore } from '../platform/idempotency';
import { createLogger } from '../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../platform/rate-limit';
import { createInMemoryRealtime } from '../platform/realtime';
import {
  createMemoryWebhookStore,
  createWebhookIntake,
  pendingRowWebhookQueue,
} from '../platform/webhooks';

// The OpenAPI documents of every surface, built from route definitions alone (no database or
// Redis). `pnpm contracts:generate` writes them through emit-openapi.ts; the contract-freeze test
// (MOD-19-QA-01b, P-0599) builds them with the same function and compares them with the committed
// files. The version is the only value read from the environment, so the test pins it.

/** The dependencies the documents are built with. */
export const openApiDeps = (version: string): AppDeps => ({
  env: {
    APP_ENV: 'local',
    APP_VERSION: version,
    CORS_ALLOWED_ORIGINS: [],
    ORIGIN_SHARED_SECRET: '',
  },
  logger: createLogger('error'),
  surfaces: {
    rateLimits: {
      policies: createPolicyStore(staticPolicySource([])),
      limiter: createMemoryRateLimiter(),
    },
    auth: denyAllAuth(),
    idempotency: createMemoryIdempotencyStore(),
    realtime: createInMemoryRealtime(createLogger('error')),
    webhooks: createWebhookIntake({
      store: createMemoryWebhookStore(),
      queue: pendingRowWebhookQueue,
      logger: createLogger('error'),
    }),
    notifications: createTestNotifications().notifications,
    adminAccess: { readMe: () => Promise.resolve(null) },
  },
  checkReadiness: () => {
    throw new Error('not available while emitting documents');
  },
});

/** Every surface's document, and the planned admin document. */
export const openApiDocuments = (version: string) => {
  const deps = openApiDeps(version);
  return {
    surfaces: Object.fromEntries(
      SURFACE_NAMES.map((surface) => [surface, buildOpenApiDocument(deps, surface)]),
    ) as Record<SurfaceName, ReturnType<typeof buildOpenApiDocument>>,
    planned: buildAdminPlannedDocument(version),
  };
};

/** The version written into the documents: APP_VERSION, else the committed 0.1.0. */
export const OPENAPI_DEFAULT_VERSION = '0.1.0';
