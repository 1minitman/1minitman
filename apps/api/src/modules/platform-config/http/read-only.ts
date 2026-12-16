import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../../../platform/http/context';
import { problemResponse } from '../../../platform/http/problem';
import {
  CLIENT_PLATFORM_HEADER,
  routeKeyOf,
  UNMATCHED_ROUTE,
} from '../../../platform/observability';
import type { ReadOnlyGate } from '../application/read-only';
import { clientPlatform } from '../domain/read-only';

/** The methods that change something; every other method is a read and always passes. */
export const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * The member writes that stay open in read-only and maintenance mode (GAP-MOD02-23, decided
 * 9 Dec 2026). The owner: the in-app safety report (MOD-09) and sign-out (MOD-03). The
 * coordinator, so that members are not stranded: token refresh, and sign-in with its code steps,
 * which MOD-03 adds here when it builds them. WebSocket client events that change data are writes.
 */
export const READ_ONLY_EXEMPT_ROUTES: readonly string[] = [
  '/v1/reports',
  '/v1/auth/logout',
  '/v1/auth/refresh',
  // MOD-03-API-04: sign-in and its new-device code steps.
  '/v1/auth/password/login',
  '/v1/auth/device/start',
  '/v1/auth/device/verify',
  // MOD-03-API-08 (TRX-144 (4)): the other sign-out routes.
  '/v1/auth/logout-others',
  '/v1/me/sessions',
  '/v1/me/sessions/:id',
  // MOD-13-API-04 (P-0563): a safety answer is never refused, maintenance or not.
  '/v1/safety/help',
  '/v1/meetups/:id/checkin',
  '/v1/meetups/:id/checkin/snooze',
];

/**
 * Rule 12 on the member surface (MOD-02-API-04): while read-only mode covers the caller, a write
 * answers 503 `maintenance` with `Retry-After`; reads keep working. `exempt` lists route patterns
 * (`/v1/things/:id`) that stay open.
 */
export const readOnlyGuard = (gate: ReadOnlyGate, exempt: readonly string[] = []) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const route = routeKeyOf(c);
    // A path with no route stays a 404: only real write endpoints are paused.
    if (
      !WRITE_METHODS.has(c.req.method.toUpperCase()) ||
      route === UNMATCHED_ROUTE ||
      exempt.includes(route)
    ) {
      return next();
    }
    const state = await gate(clientPlatform(c.req.header(CLIENT_PLATFORM_HEADER)));
    if (state.readOnly) {
      return problemResponse(c, 'maintenance', { retry_after_seconds: state.retryAfterSeconds });
    }
    return next();
  });

/** Used when the API runs without the module (tests, tools): no window is known, nothing paused. */
export const NEVER_READ_ONLY: ReadOnlyGate = () => Promise.resolve({ readOnly: false });
