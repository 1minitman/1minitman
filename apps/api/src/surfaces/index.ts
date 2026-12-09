import { SURFACES, WEBHOOKS_BASE_PATH, type SurfaceName } from '@1minitman/contracts';
import { mountAdminAccessRoutes, type AdminAccessRoutesDeps } from '../modules/admin-access';
import type { Notifications } from '../modules/notifications';
import {
  mountConfigAdminRoutes,
  mountConfigRoute,
  mountPlatformAdminRoutes,
  unwiredConfigBootstrap,
  type ConfigAdminRepository,
  type ConfigBootstrapReader,
  type PlatformAdminRepository,
} from '../modules/platform-config';
import type { AdminGuards, MemberGuards } from '../platform/auth';
import { createRouter, type Router } from '../platform/http/router';
import type { IdempotencyStore } from '../platform/idempotency';
import type { RateLimits } from '../platform/rate-limit';
import type { AdminStreamHub, WebSocketGateway } from '../platform/realtime';
import { mountWebhookRoutes, type WebhookIntake } from '../platform/webhooks';

/**
 * One router per API surface. A feature module adds its routes to the surface it serves:
 *
 *   member   /v1          member access token          (app, billing web app)
 *   public   /public/v1   no auth, rate limited        (website)
 *   admin    /admin/v1    staff session + permission   (admin console)
 *
 * Build order for every feature: API route here -> admin console -> website -> app.
 * Register module routers inside the matching function below.
 */
/** What modules receive. It grows as modules are added (database, use cases, ...). */
export interface SurfaceDeps {
  /**
   * Policies from `rate_limit_policies` and the Redis limiter. Attach with
   * `rateLimit(deps.rateLimits, '<policy key>')`, or call `checkRateLimit()` from a handler.
   */
  rateLimits: RateLimits;
  /**
   * Route guards. Member routes use `auth.member.requireMember()` (and `requireRecentAuth()` for
   * M+); admin routes use `auth.admin.requireAdmin('<permission key>')`. Attach them per route:
   * sign-in routes on both surfaces stay open.
   */
  auth: { member: MemberGuards; admin: AdminGuards };
  /**
   * Store for `Idempotency-Key` replays. Attach `idempotent(deps.idempotency)` per write route,
   * after the auth guard: required on payments, badge submit, exports, every admin write and every
   * website form (TRX-012). Lists use `defineKeysetList()` (platform/pagination); versioned writes
   * use `requireIfMatch()` and `settleConditionalWrite()` (platform/concurrency).
   */
  idempotency: IdempotencyStore;
  /**
   * Realtime (MOD-00-API-07). `gateway.register()` adds a client-to-server WebSocket event;
   * `gateway.publishToUser()` / `gateway.publish(conversationChannel(id), ...)` announce a change
   * after its transaction commits (PostgreSQL first, then pub/sub, [TR §4.2]).
   * `adminStream.stream(c, currentAdmin(c))` serves `GET /admin/v1/stream` (MOD-01);
   * `adminStream.publishToAdmin()` / `publishToAll()` raise admin events.
   */
  realtime: { gateway: WebSocketGateway; adminStream: AdminStreamHub };
  /**
   * Vendor webhooks (MOD-00-API-08). The owning module calls `webhooks.register(vendor)` with its
   * route path, signature check, event parser and the event types it processes; the intake
   * verifies, stores once in `webhook_events`, acknowledges and enqueues [TR §12].
   */
  webhooks: WebhookIntake;
  /**
   * Notifications (MOD-11-API-01). A module sends only through
   * `notifications.outbox.enqueue(tx, { templateCode, recipient, params })`, with the transaction
   * that makes the change [TR §4.2]: one row per channel of the template, sent by the worker.
   * `notifications.email` and `notifications.sms` are the direct senders for one-time codes
   * (MOD-03) and nothing else.
   */
  notifications: Notifications;
  /**
   * MOD-02: `GET /v1/config`. Without it the route still exists (OpenAPI lists it) and answers
   * 503 `dependency_unavailable`.
   */
  configBootstrap?: ConfigBootstrapReader;
  /** MOD-01: what the admin-access routes read (`GET /admin/v1/me`). */
  adminAccess: {
    readMe: AdminAccessRoutesDeps['readMe'];
    signIn?: AdminAccessRoutesDeps['signIn'];
    approvals?: AdminAccessRoutesDeps['approvals'];
    rbac?: AdminAccessRoutesDeps['rbac'];
    auditLog?: AdminAccessRoutesDeps['auditLog'];
    exports?: AdminAccessRoutesDeps['exports'];
    adminDirectory?: AdminAccessRoutesDeps['adminDirectory'];
    adminDevices?: AdminAccessRoutesDeps['adminDevices'];
  };
  /**
   * MOD-02-API-05: `/admin/v1/config/*` on the admin login. Absent, the routes are listed and
   * refuse with 503. `dropFlagCache` clears `cfg:flags` after a kill.
   */
  configAdmin?: { repository?: ConfigAdminRepository; dropFlagCache?: () => Promise<void> };
  /** MOD-02-API-06: rate limits, markets, vendors, webhook health and jobs. Absent, 503. */
  platformAdmin?: { repository?: PlatformAdminRepository };
}

const builders: Record<SurfaceName, (router: Router, deps: SurfaceDeps) => Router> = {
  member: (router, deps) =>
    mountConfigRoute(router, deps.configBootstrap ?? unwiredConfigBootstrap),
  public: (router) => router,
  admin: (router, deps) =>
    mountPlatformAdminRoutes(
      mountConfigAdminRoutes(
        mountAdminAccessRoutes(router, {
          guards: deps.auth.admin,
          readMe: deps.adminAccess.readMe,
          rateLimits: deps.rateLimits,
          idempotency: deps.idempotency,
          stream: (c, principal) => deps.realtime.adminStream.stream(c, principal),
          ...(deps.adminAccess.signIn ? { signIn: deps.adminAccess.signIn } : {}),
          ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
          ...(deps.adminAccess.rbac ? { rbac: deps.adminAccess.rbac } : {}),
          ...(deps.adminAccess.auditLog ? { auditLog: deps.adminAccess.auditLog } : {}),
          ...(deps.adminAccess.exports ? { exports: deps.adminAccess.exports } : {}),
          ...(deps.adminAccess.adminDirectory
            ? { adminDirectory: deps.adminAccess.adminDirectory }
            : {}),
          ...(deps.adminAccess.adminDevices ? { adminDevices: deps.adminAccess.adminDevices } : {}),
        }),
        {
          guards: deps.auth.admin,
          idempotency: deps.idempotency,
          publishToAdmin: (adminId, event) =>
            deps.realtime.adminStream.publishToAdmin(adminId, event),
          ...(deps.configAdmin?.repository ? { repository: deps.configAdmin.repository } : {}),
          ...(deps.configAdmin?.dropFlagCache
            ? { dropFlagCache: deps.configAdmin.dropFlagCache }
            : {}),
          ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
        },
      ),
      {
        guards: deps.auth.admin,
        idempotency: deps.idempotency,
        ...(deps.platformAdmin?.repository ? { repository: deps.platformAdmin.repository } : {}),
        ...(deps.adminAccess.approvals ? { approvals: deps.adminAccess.approvals } : {}),
      },
    ),
};

export const createSurfaceRouter = (name: SurfaceName, deps: SurfaceDeps): Router =>
  builders[name](createRouter().basePath(SURFACES[name].basePath) as Router, deps);

/** Vendor webhooks: signature verified, stored once, never part of a client SDK. */
export const createWebhooksRouter = (deps: SurfaceDeps): Router =>
  mountWebhookRoutes(createRouter().basePath(WEBHOOKS_BASE_PATH) as Router, deps.webhooks);
