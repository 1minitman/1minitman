import type { Context } from 'hono';

// P-1116 (TRX-890): every API response is `Cache-Control: no-store` unless its operation is on
// `CACHEABLE_ROUTES` and the route opts out through `cacheFor`. `defaultNoStore` (middleware.ts)
// writes the default; this file is the only place a cacheable value is allowed (the static guard
// in cache-guard.test.ts refuses any other).

/** The default for every response the list does not name, and for every response of 400 or more. */
export const NO_STORE = 'no-store';

/** A fixed value, or a check for a value the route computes (the plans' max-age is a setting). */
export type CacheValueMatcher = string | ((value: string) => boolean);

const PLANS_MAX_AGE = /^public, max-age=\d+$/;

/**
 * `plans.cache_max_age_seconds` (billing-plans `plansCacheControl`): `public, max-age=<n>`, or
 * `no-cache` once an admin clears it.
 */
const plansValue = (value: string): boolean => value === 'no-cache' || PLANS_MAX_AGE.test(value);

/**
 * The operations whose successful answers may be kept by a cache, as `METHOD path` with the
 * OpenAPI path (`{param}`), and the value each may send. All are the same for every caller, so
 * nothing personal is kept:
 * - the site and app config, published legal versions, plans and string catalogues (anonymous);
 * - the abuse rule pack (behind sign-in but the same for every member, so `private`);
 * - the two admin SSE streams, whose `no-cache` Hono's `streamSSE` writes (no `cacheFor` call).
 * The CMS export and preview stay `no-store` (token-gated, drafts), as do help and member legal
 * (P-1116 ruling: they can be added here later if load calls for it).
 */
export const CACHEABLE_ROUTES: Readonly<Record<string, CacheValueMatcher>> = {
  'GET /public/v1/config': 'public, max-age=60',
  // Anonymous today: the same config for every caller. The day this route reads the member (a
  // flag by plan, a per-member experiment), it must leave `public` (move to `private` or off the
  // list), or a shared cache could serve one member's config to another (review of #1082).
  'GET /v1/config': 'public, max-age=60',
  'GET /public/v1/legal/{kind}/versions': 'public, max-age=60',
  'GET /public/v1/plans': plansValue,
  'GET /v1/plans': plansValue,
  'GET /public/v1/i18n/{locale}': 'public, max-age=60, stale-while-revalidate=60',
  'GET /v1/i18n/{locale}': 'public, max-age=60, stale-while-revalidate=60',
  'GET /v1/abuse-rules/pack': 'private, max-age=60',
  'GET /admin/v1/stream': 'no-cache',
  'GET /admin/v1/network/stream': 'no-cache',
};

/** Whether `value` is what the list allows for `operation` (`METHOD /path/{param}`). */
export const isAllowedCacheValue = (operation: string, value: string): boolean => {
  const matcher = Object.hasOwn(CACHEABLE_ROUTES, operation)
    ? CACHEABLE_ROUTES[operation]
    : undefined;
  if (matcher === undefined) return false;
  return typeof matcher === 'string' ? matcher === value : matcher(value);
};

/** Whether some operation on `CACHEABLE_ROUTES` allows `value`. */
const anyAllows = (value: string): boolean =>
  Object.keys(CACHEABLE_ROUTES).some((operation) => isAllowedCacheValue(operation, value));

/**
 * The only way a route opts out of `no-store`: sets `Cache-Control: value`. A value no entry of
 * `CACHEABLE_ROUTES` allows is written as `no-store` instead, so nothing off the list is cached.
 * Which routes may call it is held by the static guard (cache-guard.test.ts: each call site maps
 * to its operations on the list); a route mounted in a test without its base path still works.
 * A response of 400 or more is `no-store` whatever was set here (`defaultNoStore`).
 */
export const cacheFor = (c: Context, value: string): void => {
  c.header('Cache-Control', anyAllows(value) ? value : NO_STORE);
};
