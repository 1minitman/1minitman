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
 * Rule 12 on the member surface (MOD-02-API-04): while read-only mode covers the caller, a write
 * answers 503 `maintenance` with `Retry-After`; reads keep working. `exempt` lists route patterns
 * (`/v1/things/:id`) that stay open; none is decided yet (GAP-MOD02-23).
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
