import { SURFACES, WEBHOOKS_BASE_PATH, type SurfaceName } from '@1minitman/contracts';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../http/context';
import { problemResponse } from '../http/problem';

const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * Largest request body per surface, in bytes (MOD-00 plan section 4.1 behaviour 12,
 * [TR §13.1] "body-size limits per surface"). The sources give no numbers: these are
 * **Recommendation** values in GAP-MOD00-37, to move into `remote_config` with the other
 * timeouts and limits. Media never travels through the API (presigned PUT into
 * `media-quarantine`, behaviour 14), so every body is JSON or a vendor event.
 *
 * `webhooks` is the cap GAP-MOD00-35 asks for; that gap stays open for the owner's value and the
 * webhook rate-limit policy.
 */
export const BODY_LIMITS: Readonly<Record<SurfaceName | 'webhooks' | 'other', number>> = {
  member: 1 * MIB,
  admin: 1 * MIB,
  /** Website forms only [WEB §5.10]. */
  public: 64 * KIB,
  webhooks: 1 * MIB,
  /** `/health`, `/ready`, the WebSocket upgrade, `/docs`: none takes a body. */
  other: 64 * KIB,
};

/** The largest of all limits, for the server's own cap (`maxRequestBodySize` in `Bun.serve`). */
export const MAX_BODY_BYTES = Math.max(...Object.values(BODY_LIMITS));

const PREFIXES: ReadonlyArray<readonly [string, keyof typeof BODY_LIMITS]> = [
  [SURFACES.admin.basePath, 'admin'],
  [SURFACES.public.basePath, 'public'],
  [SURFACES.member.basePath, 'member'],
  [WEBHOOKS_BASE_PATH, 'webhooks'],
];

export type BodyLimitName = keyof typeof BODY_LIMITS;

/** Which surface's limit a path falls under. `/v1` is tested after `/public/v1` and `/admin/v1`. */
export const bodyLimitNameFor = (path: string): BodyLimitName => {
  for (const [prefix, name] of PREFIXES) {
    if (path === prefix || path.startsWith(`${prefix}/`)) return name;
  }
  return 'other';
};

/** Which limit a path falls under. */
export const bodyLimitFor = (
  path: string,
  limits: Readonly<Record<BodyLimitName, number>> = BODY_LIMITS,
): number => limits[bodyLimitNameFor(path)];

/**
 * The `remote_config` keys of the limits (P-1003, TRX-779, migration 0287), read through the live
 * settings: `platform.body_limit_bytes.<surface>`. Each key can only lower its limit: its bounds
 * stop at today's value (a larger body is a security change), and the middleware holds every
 * value to {@link BODY_LIMITS} as well. The floors keep a typo from breaking real traffic
 * (coordinator, 25 Dec 2026).
 */
export const BODY_LIMIT_SETTINGS = {
  'platform.body_limit_bytes.member': {
    fallback: BODY_LIMITS.member,
    min: 64 * KIB,
    max: BODY_LIMITS.member,
  },
  'platform.body_limit_bytes.admin': {
    fallback: BODY_LIMITS.admin,
    min: 64 * KIB,
    max: BODY_LIMITS.admin,
  },
  'platform.body_limit_bytes.public': {
    fallback: BODY_LIMITS.public,
    min: 16 * KIB,
    max: BODY_LIMITS.public,
  },
  'platform.body_limit_bytes.webhooks': {
    fallback: BODY_LIMITS.webhooks,
    min: 256 * KIB,
    max: BODY_LIMITS.webhooks,
  },
  'platform.body_limit_bytes.other': {
    fallback: BODY_LIMITS.other,
    min: 16 * KIB,
    max: BODY_LIMITS.other,
  },
} as const;

/** A limit: fixed, or read when each request arrives. */
export type BodyLimitValue = number | (() => number);

/**
 * Refuses a body over its surface's limit with 413 `payload_too_large`, carrying the limit in
 * bytes as `limit` (1MM-STD-13 section 4.1: "say the limit"). The declared `Content-Length` is
 * checked first; a chunked body is counted as it streams and refused as soon as it passes the
 * limit, so an oversized body is never read whole.
 */
export const bodyLimits = (
  limits: Readonly<Record<BodyLimitName, BodyLimitValue>> = BODY_LIMITS,
): MiddlewareHandler<AppEnv> => {
  // One Hono handler per size, made on first use: a size an admin sets is built once.
  const handlers = new Map<number, MiddlewareHandler<AppEnv>>();
  const handlerFor = (maxSize: number) => {
    let handler = handlers.get(maxSize);
    if (!handler) {
      handler = bodyLimit({
        maxSize,
        // Hono types this context loosely; the middleware runs inside the app's AppEnv.
        onError: (c) =>
          problemResponse(c as Context<AppEnv>, 'payload_too_large', { limit: maxSize }),
      });
      handlers.set(maxSize, handler);
    }
    return handler;
  };
  return createMiddleware<AppEnv>((c, next) => {
    const name = bodyLimitNameFor(c.req.path);
    const value = limits[name];
    // Never above today's limit, whatever the setting says: a setting can only lower it.
    const maxSize = Math.min(typeof value === 'function' ? value() : value, BODY_LIMITS[name]);
    return handlerFor(maxSize)(c, next);
  });
};
