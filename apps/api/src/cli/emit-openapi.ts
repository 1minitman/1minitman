import { createTestNotifications } from '../modules/notifications';
import { SURFACE_NAMES, SURFACES } from '@1minitman/contracts';
import { SPLIT_DOCUMENTS, writeOpenApiDocument } from '@1minitman/contracts/openapi-parts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

// Writes one OpenAPI document per surface into packages/contracts/openapi/: one file, or parts
// under openapi/<surface>/ for the large ones (SPLIT_DOCUMENTS, openapi-parts.mjs, P-0573).
// Needs no database or Redis: documents are built from route definitions alone.
const deps: AppDeps = {
  env: {
    APP_ENV: 'local',
    APP_VERSION: process.env.APP_VERSION ?? '0.1.0',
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
};

const outDir = join(import.meta.dirname, '../../../../packages/contracts/openapi');
mkdirSync(outDir, { recursive: true });
for (const surface of SURFACE_NAMES) {
  const prefix = SPLIT_DOCUMENTS.includes(surface) ? `${SURFACES[surface].basePath}/` : null;
  const files = writeOpenApiDocument(outDir, surface, buildOpenApiDocument(deps, surface), prefix);
  console.log(`wrote ${files.length === 1 ? files[0] : `${files.length} parts of ${surface}`}`);
}
// Planned admin routes: contracts only, never served (admin-planned.ts). No client types are
// generated from this document.
const planned = join(outDir, 'admin-planned.json');
writeFileSync(
  planned,
  `${JSON.stringify(buildAdminPlannedDocument(deps.env.APP_VERSION), null, 2)}\n`,
);
console.log(`wrote ${planned}`);
