import { assertAppEnv, createDatabase } from '@1minitman/db';
import { RedisClient } from 'bun';
import { createApp } from './app';
import { loadEnv } from './config/env';
import {
  createAdminAccess,
  createPasskeyVerifier,
  createRedisSignInState,
  SESSION_REVOKED_EVENT,
  SECURITY_ALERT_EVENT,
  AUDIT_APPENDED_EVENT,
  AUDIT_APPENDED_PERMISSION,
  onAuditCommitted,
} from './modules/admin-access';
import { createRangeBreachCheck } from './platform/passwords';
import { createFieldCipher, fieldKeySourceFromEnv } from './platform/crypto';
import { createEntitlementResolver } from '@1minitman/entitlements';
import { createNotifications } from './modules/notifications';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  createAccountRepository,
  createSessionTokens,
  createSignOut,
  postgresEntitlementSource,
  redisEntitlementCache,
} from './modules/member-identity';
import { createCheckReadiness, postgresProbe, redisProbe } from './modules/system';
import { MAX_BODY_BYTES } from './platform/body-limit';
import {
  createAdminGuards,
  createMemberGuards,
  createRedisSessionDenyList,
  denyAllMemberAuthPorts,
} from './platform/auth';
import { createRedisIdempotencyStore } from './platform/idempotency';
import { createLogger } from './platform/logger';
import { createR2Storage, r2ConfigFromEnv } from './platform/storage';
import {
  createRequestMetrics,
  createSentryTelemetry,
  postgresMetricsSink,
  startMetricsFlusher,
} from './platform/observability';
import {
  createAdminStreamHub,
  createRedisConnectionRegistry,
  createRedisRelay,
  createWebSocketGateway,
} from './platform/realtime';
import {
  createPolicyStore,
  createRedisRateLimiter,
  postgresPolicySource,
  subscribeToPolicyChanges,
} from './platform/rate-limit';
import {
  createWebhookIntake,
  pendingRowWebhookQueue,
  postgresWebhookStore,
} from './platform/webhooks';

// Composition root: the only place that knows concrete infrastructure.
const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL, { service: 'api', env: env.APP_ENV });
// Sentry before anything else (MOD-00-API-09, DEC-003): tracing wraps the pools below, so one
// trace joins a request to its queries (TRX-097). No DSN, no telemetry.
const telemetry = createSentryTelemetry({
  dsn: env.SENTRY_DSN_API,
  environment: env.APP_ENV,
  release: env.APP_VERSION,
  tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
});

const database = createDatabase({
  url: env.DATABASE_URL,
  surface: 'member',
  appEnv: env.APP_ENV,
  applicationName: 'api',
  instrument: telemetry.instrumentSql,
});
// The admin surface has its own pool and login; admin modules take it through withAdminTx.
const adminDatabase = createDatabase({
  url: env.ADMIN_DATABASE_URL,
  surface: 'admin',
  appEnv: env.APP_ENV,
  max: 5,
  applicationName: 'api-admin',
  instrument: telemetry.instrumentSql,
});
// TRX-056: in production each login must carry app.env = 'production' as a role setting.
await Promise.all([assertAppEnv(database), assertAppEnv(adminDatabase)]);
const redis = new RedisClient(env.REDIS_URL);
// A subscribed connection can run no other command, so the reload listener has its own.
const redisSubscriber = new RedisClient(env.REDIS_URL);

// Limits come only from rate_limit_policies: loaded before the first request (a failure stops the
// start), then reloaded on every change message and after a reconnect (MOD-00-API-03).
const rateLimitPolicies = createPolicyStore(postgresPolicySource(database), logger);
await rateLimitPolicies.reload();
const stopPolicyReload = await subscribeToPolicyChanges(redisSubscriber, rateLimitPolicies, logger);
const rateLimits = { policies: rateLimitPolicies, limiter: createRedisRateLimiter(redis) };

// Realtime (MOD-00-API-07): one relay over its own subscriber connection, shared by the member
// WebSocket gateway and the admin SSE hub. Token checks deny by default until MOD-03; the admin
// stream filter until MOD-01, which also mounts GET /admin/v1/stream.
const realtimeSubscriber = new RedisClient(env.REDIS_URL);
const relay = createRedisRelay({ subscriber: realtimeSubscriber, publisher: redis, logger });
// Member tokens (MOD-03-API-02): with the Ed25519 key pair, access tokens verify, `M+` reads the
// re-auth window and `POST /v1/auth/refresh` rotates. Without it (only `local` may start so)
// every guarded member route stays 401 and refresh answers 503.
const accessTokenKeys = accessTokenKeysFromEnv(env);
const accessTokens = accessTokenKeys
  ? createAccessTokens(accessTokenKeys, accessTokenIssuer(env.APP_ENV))
  : null;
const sessionTokens = accessTokens
  ? createSessionTokens({ database, redis, access: accessTokens, logger })
  : null;
if (!sessionTokens) {
  logger.warn('member tokens are off: no JWT key pair', {
    missing: ['JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY'],
  });
}
const memberAuthPorts = {
  ...denyAllMemberAuthPorts(),
  denyList: createRedisSessionDenyList(redis),
  ...(accessTokens && sessionTokens
    ? { tokens: accessTokens, recentAuth: sessionTokens.recentAuth }
    : {}),
};
const gateway = createWebSocketGateway({
  tokens: memberAuthPorts.tokens,
  denyList: memberAuthPorts.denyList,
  relay,
  registry: createRedisConnectionRegistry(redis),
  // Feature events that name a `rateLimitPolicy` (MOD-08 `messages.user`) consume it here.
  rateLimits,
  logger,
});

// Vendor webhooks (MOD-00-API-08): owning modules register their vendors on `webhooks`. Until a
// processing queue is named (GAP-MOD00-29) a stored event waits as `received` for webhooks.retry.
const webhooks = createWebhookIntake({
  store: postgresWebhookStore(database),
  queue: pendingRowWebhookQueue,
  logger,
});

// Notifications (MOD-11-API-01): the enqueue port, the e-mail and SMS senders, and the Resend and
// Termii webhooks on the intake above.
const notifications = createNotifications({ env, webhooks, logger });

// Field encryption of `_enc` columns (TRX-057, 1MM-ADR-0083): KMS in production, the local
// master key before it. Without a key every `_enc` read and write refuses (503).
const fieldKeys = fieldKeySourceFromEnv(env);
if (!fieldKeys) {
  logger.warn('field encryption is off: TOTP factors cannot be used', {
    missing: [env.APP_ENV === 'production' ? 'AWS_KMS_KEY_ID' : 'FIELD_ENCRYPTION_KEY'],
  });
}

// Admin access (MOD-01): the session cookie and pipeline (API-01, API-03) and sign-in (API-04).
// Console export links (GAP-MOD01-05 (d)): signed in the `exports` bucket when storage is set.
// Without it the API still starts and a link answers `dependency_unavailable`.
const exportsStorage =
  (env.R2_ENDPOINT || env.R2_ACCOUNT_ID) && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY
    ? createR2Storage(r2ConfigFromEnv(env))
    : null;
if (!exportsStorage) {
  logger.warn('console export links are off: storage not set', {
    missing: ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
  });
}
const adminAccess = createAdminAccess({
  appEnv: env.APP_ENV,
  database: adminDatabase,
  exportsStorage,
  // Called after a commit, never during start-up, so `adminStream` below is defined by then.
  sessionsEnded: (adminId) =>
    adminStream.publishToAdmin(adminId, {
      type: SESSION_REVOKED_EVENT,
      data: {},
      permission: null,
    }),
  // A sign-in alert to the admin it is about and to each holder of admins.manage (TRX-121).
  alertRaised: async (alert) => {
    for (const adminId of alert.recipients) {
      await adminStream.publishToAdmin(adminId, {
        type: SECURITY_ALERT_EVENT,
        data: { id: alert.id, rule: alert.rule, admin_id: alert.adminId },
        permission: null,
      });
    }
  },
  logger,
  // Approval events and bell rows after each committed request and decision (TRX-116).
  approvalEvents: (adminId, event) => adminStream.publishToAdmin(adminId, event),
  signIn: {
    state: createRedisSignInState(redis),
    cipher: createFieldCipher(fieldKeys),
    passkeys: createPasskeyVerifier(env.ADMIN_CONSOLE_ORIGIN),
    breach: createRangeBreachCheck({ baseUrl: env.PWNED_RANGE_URL }),
  },
});
// The admin event stream (MOD-00-API-07): MOD-01 decides who receives each event.
const adminStream = createAdminStreamHub({
  relay,
  filter: adminAccess.streamFilter,
  logger,
});
// Each committed audit row to the holders of audit.read (GAP-MOD01-05 (e), TRX-121).
onAuditCommitted((rows) => {
  for (const row of rows) {
    void adminStream
      .publishToAll({
        type: AUDIT_APPENDED_EVENT,
        data: { id: String(row.id), action: row.action, created_at: row.createdAt.toISOString() },
        permission: AUDIT_APPENDED_PERMISSION,
      })
      .catch((error: unknown) => logger.warn('audit.appended not published', { error }));
  }
});
if (!env.ADMIN_CONSOLE_ORIGIN) {
  logger.warn('admin passkeys are off: ADMIN_CONSOLE_ORIGIN not set', {
    missing: ['ADMIN_CONSOLE_ORIGIN'],
  });
}
if (env.APP_ENV !== 'local' && !env.ADMIN_EDGE_SECRET) {
  logger.warn('admin surface is closed: ADMIN_EDGE_SECRET not set', {
    missing: ['ADMIN_EDGE_SECRET'],
  });
}

// Request rollups (MOD-00 behaviour 15): measured in memory, flushed each minute to
// api_request_rollups and api_request_samples on the member pool, off the request path.
const metrics = createRequestMetrics();
const metricsFlusher = startMetricsFlusher({
  metrics,
  sink: postgresMetricsSink(database),
  logger,
});

const app = createApp({
  env,
  logger,
  observability: { metrics, telemetry },
  checkReadiness: createCheckReadiness({
    database: postgresProbe(database),
    redis: redisProbe(redis),
  }),
  surfaces: {
    rateLimits,
    auth: {
      // Member tokens from MOD-03-API-02 when the key pair is set; deny-all otherwise.
      member: createMemberGuards(memberAuthPorts),
      admin: createAdminGuards(adminAccess.ports),
    },
    idempotency: createRedisIdempotencyStore(redis),
    realtime: { gateway, adminStream },
    webhooks,
    notifications,
    memberIdentity: {
      // MOD-03-API-09: the billing web app's cookie session; writes only from allowed origins.
      web: { appEnv: env.APP_ENV, allowedOrigins: env.CORS_ALLOWED_ORIGINS },
      ...(sessionTokens
        ? {
            tokens: sessionTokens,
            signOut: createSignOut({ database, tokens: sessionTokens, logger }),
          }
        : {}),
      // MOD-03-API-08: the member's own account and the read-only entitlements (ruling R2).
      repository: createAccountRepository(database),
      entitlements: createEntitlementResolver({
        source: postgresEntitlementSource(database),
        cache: redisEntitlementCache(redis),
        onCacheError: (operation, error) =>
          logger.warn('entitlement cache unavailable, read from the database', {
            operation,
            error: error instanceof Error ? error.message : String(error),
          }),
      }),
    },
    adminAccess: {
      readMe: adminAccess.readMe,
      ...(adminAccess.signIn ? { signIn: adminAccess.signIn } : {}),
      approvals: adminAccess.approvals,
      rbac: adminAccess.rbac,
      auditLog: adminAccess.auditLog,
      exports: adminAccess.exports,
      adminDirectory: adminAccess.adminDirectory,
      adminDevices: adminAccess.adminDevices,
    },
  },
});

// `fetch` passes the server on, so the WebSocket route can upgrade the request.
const server = Bun.serve({
  port: env.API_PORT,
  // The server's own cap, behind the per-surface limits of bodyLimits() (MOD-00-API-05).
  maxRequestBodySize: MAX_BODY_BYTES,
  fetch: (request, bunServer) => app.fetch(request, bunServer),
  websocket: gateway.websocket,
});
logger.info('api listening', { url: `http://localhost:${server.port}`, docs: '/docs' });

const shutdown = async (signal: string) => {
  logger.info('shutting down', { signal });
  // Drain: admin streams end and sockets close with 1001 so clients reconnect to another
  // replica; an open stream would otherwise keep server.stop() waiting.
  adminStream.close();
  await gateway.close();
  await server.stop();
  await stopPolicyReload().catch(() => {});
  // The last partial minute is written before the pool closes; queued Sentry data is sent.
  await metricsFlusher.stop().catch(() => {});
  await telemetry.flush(2_000).catch(() => false);
  redisSubscriber.close();
  realtimeSubscriber.close();
  redis.close();
  await Promise.all([database.close(), adminDatabase.close()]);
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
