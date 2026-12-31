import type { ProblemCode } from '@1minitman/contracts';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { ProblemError, type ProblemDetails } from '../errors';
import type { AppEnv } from '../http/context';
import { problemResponse } from '../http/problem';
import { clientIp } from '../rate-limit';
import type { AdminPrincipal } from './principals';
import { errorLabel } from '../logger';

/*
 * Admin auth skeleton (MOD-00 plan section 4.1, behaviour 4; [ADM §1.1], [TR §7.1]).
 * `requireAdmin(permission)` runs the authorisation pipeline in the order of [ADM §1.1]
 * (MOD-01 plan section 4.3 rule 1): session live, admin status active, permission held now,
 * scope matches the target, IP allowed, fresh MFA for `requires_reauth` permissions. The first
 * check that refuses ends the request; later checks never run.
 *
 * Every check is a port. MOD-01 (MOD-01-API-01, MOD-01-API-03) supplies the implementations;
 * until then the composition root wires `denyAllAdminAuthPorts()` and every guarded route
 * answers 401. The admin cookie is the only credential: a member token is never accepted here
 * (MOD-01 rule 4), because nothing in this pipeline reads one.
 */

/** What a check sees of the request. Framework-free, so MOD-01 can test checks without Hono. */
export interface AdminRequest {
  method: string;
  /** Path without the query string. */
  path: string;
  headers: Headers;
  /** Caller address, as the rate limiter and origin lock see it. */
  ip: string;
  /** P-1042: the matched route as `METHOD /admin/v1/path`, OpenAPI `{param}` names. */
  route?: string;
  /** P-1042: the JSON body, read on demand (the reason check); undefined when it is not JSON. */
  readJson?: () => Promise<unknown>;
}

/** A refusal: a registry code (1MM-STD-13 sections 4.1 and 4.6) and its extension members. */
export interface AdminRefusal {
  allow: false;
  code: ProblemCode;
  details?: ProblemDetails;
}
export type AdminCheckResult = { allow: true } | AdminRefusal;
export type AdminSessionResult = { allow: true; principal: AdminPrincipal } | AdminRefusal;

export interface AdminCheckInput {
  principal: AdminPrincipal;
  /** The `admin_permissions.key` the route requires. */
  permission: string;
  /**
   * The route matches its target against the admin's scopes itself (`scopeAllows`, or a list
   * query filtered by `adminScopes`). Without it the permission counts only in global scope, so a
   * route that forgets scope never shows a scoped admin every row (rule 2).
   */
  scoped: boolean;
  request: AdminRequest;
}
export type AdminCheck = (input: AdminCheckInput) => Promise<AdminCheckResult>;

export interface AdminAuthPorts {
  /**
   * Resolves the session cookie: `revoked_at IS NULL`, `idle_expires_at > now()`,
   * `expires_at > now()`. Refuse with `unauthenticated` (no or unknown cookie) or
   * `session_expired` (revoked, idle or past absolute expiry).
   */
  session: (request: AdminRequest) => Promise<AdminSessionResult>;
  /** `admin_users.status = 'active'`. */
  status: AdminCheck;
  /** Held now in `v_admin_effective_permissions`; refuse with `permission` and the key. */
  permission: AdminCheck;
  /**
   * The admin's scope matches the target; refuse with `not_found`, never `permission`, so scope
   * cannot be probed. Lists filter by scope in the query instead.
   */
  scope: AdminCheck;
  /** `ip_access_rules` allow-list; refuse with `ip_not_allowed`. */
  ip: AdminCheck;
  /** For `requires_reauth` permissions, MFA verified within the window; else `reauth_required`. */
  reauth: AdminCheck;
  /**
   * P-1042 (TRX-818): for a write of a `requires_reason` permission, a non-empty body `reason`
   * unless the route is on `REASON_EXEMPT_ROUTES`; else 422 `validation` on `reason`.
   */
  reason: AdminCheck;
}

/** The checks after the session, in pipeline order ([ADM §1.1]). */
export const ADMIN_PIPELINE = ['status', 'permission', 'scope', 'ip', 'reauth', 'reason'] as const;

const refuse = (code: ProblemCode, details?: ProblemDetails): AdminRefusal => ({
  allow: false,
  code,
  ...(details ? { details } : {}),
});

/** Deny by default: every check refuses with the code its own refusal uses. */
export const denyAllAdminAuthPorts = (): AdminAuthPorts => ({
  session: () => Promise.resolve(refuse('unauthenticated')),
  status: () => Promise.resolve(refuse('suspended')),
  permission: ({ permission }) => Promise.resolve(refuse('permission', { permission })),
  scope: () => Promise.resolve(refuse('not_found')),
  ip: () => Promise.resolve(refuse('ip_not_allowed')),
  reauth: () => Promise.resolve(refuse('reauth_required')),
  reason: () => Promise.resolve(refuse('validation')),
});

const adminRequest = (c: Context<AppEnv>): AdminRequest => ({
  method: c.req.method,
  path: c.req.path,
  headers: c.req.raw.headers,
  ip: clientIp(c),
  route: `${c.req.method} ${c.req.routePath.replace(/:(\w+)/g, '{$1}')}`,
  // Read as text, which the route's own validator then reuses from Hono's body cache; a body that
  // is not JSON (a multipart upload) is never touched, so its own read is not spoiled.
  readJson: async () => {
    if (!(c.req.header('content-type') ?? '').includes('application/json')) return undefined;
    try {
      return JSON.parse(await c.req.text()) as unknown;
    } catch {
      return undefined;
    }
  },
});

export interface AdminGuards {
  /** Runs the pipeline for `permission` and puts the principal in context (`currentAdmin(c)`). */
  requireAdmin: (
    permission: string,
    options?: { scoped?: boolean },
  ) => ReturnType<typeof createMiddleware<AppEnv>>;
  /**
   * The session part only, for routes every signed-in admin may call (`GET /me`, sign-out):
   * session live, status, IP. No permission, scope or step-up.
   */
  requireAdminSession: () => ReturnType<typeof createMiddleware<AppEnv>>;
}

/** The checks of `requireAdminSession`, in pipeline order. */
export const ADMIN_SESSION_PIPELINE = ['status', 'ip'] as const;

const guard = (
  ports: AdminAuthPorts,
  permission: string,
  scoped: boolean,
  steps: readonly (keyof AdminAuthPorts)[],
) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const request = adminRequest(c);
    // Fail closed on a dependency that cannot be read (P-0615, TRX-400), as the member guard does
    // (member.ts): the session lookup or a pipeline check that throws answers 503
    // `dependency_unavailable`, logged at error level so an outage alerts, and the request never
    // reaches the handler. Only these reads are caught; anything else still throws (500).
    const unavailable = (what: string, error: unknown) => {
      c.get('logger').error(`admin ${what} unavailable, refusing request`, {
        error: errorLabel(error),
      });
      return problemResponse(c, 'dependency_unavailable');
    };
    let session: AdminSessionResult;
    try {
      session = await ports.session(request);
    } catch (error) {
      return unavailable('session', error);
    }
    if (!session.allow) return problemResponse(c, session.code, session.details);
    const input: AdminCheckInput = { principal: session.principal, permission, scoped, request };
    for (const step of steps) {
      let result: AdminCheckResult;
      try {
        result = await (ports[step] as AdminCheck)(input);
      } catch (error) {
        return unavailable(`${step} check`, error);
      }
      // P-1088 (1MM-STD-13 section 7.3): a refusal after the session check names the admin and
      // the session on the log line, from the session the guard itself resolved, never from the
      // request. Log-only: the response body does not carry them.
      if (!result.allow) {
        return problemResponse(c, result.code, result.details, {
          fields: {
            admin_id: session.principal.adminId,
            admin_session_id: session.principal.sessionId,
          },
        });
      }
    }
    c.set('admin', session.principal);
    return next();
  });

export const createAdminGuards = (ports: AdminAuthPorts): AdminGuards => ({
  requireAdmin: (permission, options) => {
    if (!permission) throw new Error('requireAdmin needs a permission key');
    return guard(ports, permission, options?.scoped ?? false, ADMIN_PIPELINE);
  },
  requireAdminSession: () => guard(ports, '', false, ADMIN_SESSION_PIPELINE),
});
/**
 * A route open to the holders of any one of `permissions` (e.g. A30 acceptance: `privacy.requests`
 * or `analytics.read`, MOD-16 plan §4.1). Each permission's full pipeline runs in turn, step-up
 * included for a permission that needs it; the first that passes lets the request through. When
 * none does, the answer is the last one's refusal: list the permission the route documents in
 * `x-admin-permission` last, so a caller with none of them is told that one. `scoped` is passed to
 * each permission's guard, as `requireAdmin`'s: the route then filters by every permission's
 * scopes itself (the support inbox, P-0641).
 */
export const requireAnyAdmin = (
  guards: AdminGuards,
  permissions: readonly string[],
  options?: { scoped?: boolean },
) => {
  if (permissions.length === 0) throw new Error('requireAnyAdmin needs a permission key');
  const each = permissions.map((permission) =>
    options?.scoped === undefined
      ? guards.requireAdmin(permission)
      : guards.requireAdmin(permission, { scoped: options.scoped }),
  );
  return createMiddleware<AppEnv>(async (c, next) => {
    let refusal: Response | void = undefined;
    for (const guard of each) {
      let passed = false;
      refusal = await guard(c, () => {
        passed = true;
        return Promise.resolve();
      });
      if (passed) {
        // An earlier guard's refusal was not the answer: its problem must not be logged.
        c.set('problem', undefined);
        return next();
      }
      // An outage (503 `dependency_unavailable`) is not a refusal another permission can get past:
      // answer it at once rather than letting a later guard's 403 hide it (P-0575 after P-0615).
      if (refusal instanceof Response && refusal.status === 503) return refusal;
    }
    return refusal;
  });
};

/** The admin `requireAdmin()` put in context. Throws 401 on a route without the guard. */
export const currentAdmin = (c: Context<AppEnv>): AdminPrincipal => {
  const principal = c.get('admin');
  if (!principal) throw new ProblemError('unauthenticated');
  return principal;
};
