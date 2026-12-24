import {
  PROBLEM_CODES,
  WEBHOOKS_BASE_PATH,
  type ProblemCode,
  type SurfaceName,
} from '@1minitman/contracts';
import {
  ADMIN_PERMISSION_EXTENSION,
  PROBLEM_CODES_EXTENSION,
  problemResponses,
  RATE_LIMIT_POLICY_EXTENSION,
} from '@1minitman/contracts/routes';

/*
 * The answers the platform gives a route that its definition does not list by hand (P-0630,
 * GAP-MOD19-11, TRX-414; `api-coordinator` ruling B, 16 Dec 2026). A pure function: the router
 * registers the derived copy, so the generated documents carry it, while the route constants stay
 * as authored. `expectContract` and the response gate judge against the same derived set.
 *
 * Each rule names its source, and a test proves the source answers it:
 * - 422 `validation`: the router's `defaultHook` refuses a request that fails the route's
 *   `request` schemas (params, query, headers or body).
 * - 400 `bad_request`: a JSON body that does not parse, before the schema is read.
 * - 429 `rate_limited`: the `rateLimit` middleware of a route with a rate-limit policy.
 * - 503 `maintenance`: the member surface's read-only guard, for a write method on a route not in
 *   its exempt list.
 * - 403 `ip_blocked`: the IP rule check (MOD-17-API-02, P-0771), for every route of the member and
 *   public surfaces and under `/webhooks`; the admin surface is MOD-01's check.
 * - 404 `not_found`: the admin pipeline's scope step (MOD-01 rule 2, `pipeline-ports.ts`), for
 *   every admin route that requires a permission. An unscoped route accepts the permission only in
 *   global scope and refuses a scope-only holder with 404 (never 403); a scoped route answers 404
 *   for a target outside the admin's scopes. Scoped list routes, which filter instead, are
 *   over-declared, which is harmless (P-0969, GAP-MOD19-14; coordinator, 24 Dec 2026).
 */

/** The methods the read-only guard refuses (as its own `WRITE_METHODS`). */
const WRITE_METHODS: ReadonlySet<string> = new Set(['post', 'put', 'patch', 'delete']);

/** A route definition as `createRoute` builds it: what the derivation reads. */
export interface DerivableRoute {
  method: string;
  path: string;
  request?: {
    params?: unknown;
    query?: unknown;
    headers?: unknown;
    body?: { content?: Record<string, unknown> };
  };
  responses: Record<string | number, unknown>;
  [RATE_LIMIT_POLICY_EXTENSION]?: string | null;
  [ADMIN_PERMISSION_EXTENSION]?: string | null;
}

/** Where a route is registered. */
export interface DeriveContext {
  /** The surface the router serves; only `member` carries the read-only guard. */
  surface?: SurfaceName;
  /** The member read-only guard's exempt routes, as its route keys (`/v1/me/sessions/:id`). */
  readOnlyExempt?: readonly string[];
  /** The surface's base path (`/v1`), so a route's key can be matched against the exempt list. */
  basePath?: string;
}

/** A route's key as the read-only guard sees it: the base path and `:param` segments. */
export const routeKeyOf = (basePath: string, path: string) =>
  `${basePath}${path.replace(/\{([^}]+)\}/g, ':$1')}`;

/** The problem codes the platform adds to `route` in `ctx`. */
export const derivedCodes = (route: DerivableRoute, ctx: DeriveContext = {}): ProblemCode[] => {
  const codes: ProblemCode[] = [];
  const request = route.request ?? {};
  if (request.params || request.query || request.headers || request.body) codes.push('validation');
  const bodyTypes = Object.keys(request.body?.content ?? {});
  if (bodyTypes.some((type) => type === 'application/json' || type.endsWith('+json'))) {
    codes.push('bad_request');
  }
  const policy = route[RATE_LIMIT_POLICY_EXTENSION];
  if (policy !== undefined && policy !== null) codes.push('rate_limited');
  if (
    ctx.surface === 'member' &&
    WRITE_METHODS.has(route.method.toLowerCase()) &&
    !(ctx.readOnlyExempt ?? []).includes(routeKeyOf(ctx.basePath ?? '', route.path))
  ) {
    codes.push('maintenance');
  }
  const permission = route[ADMIN_PERMISSION_EXTENSION];
  if (ctx.surface === 'admin' && permission !== undefined && permission !== null) {
    codes.push('not_found');
  }
  if (
    ctx.surface === 'member' ||
    ctx.surface === 'public' ||
    (ctx.basePath ?? '').startsWith(WEBHOOKS_BASE_PATH)
  ) {
    codes.push('ip_blocked');
  }
  return codes;
};

type Declared = Record<string, unknown> & { [PROBLEM_CODES_EXTENSION]?: string[] };

/**
 * `route` with every derived code declared under its status: added to a problem response the route
 * already declares there, or as a new problem response. A copy; `route` is not changed. A status
 * the route already declares with a non-problem body is left as it is.
 */
/** Each derived copy's authored route, so a check can tell a contract route from a test's own. */
const authoredOf = new WeakMap<object, object>();

/** The route as authored: the constant a derived copy was made from, or the route itself. */
export const authoredRoute = <R extends object>(route: R): R =>
  (authoredOf.get(route) as R) ?? route;

export const deriveResponses = <R extends DerivableRoute>(route: R, ctx: DeriveContext = {}): R => {
  const codes = derivedCodes(route, ctx);
  if (codes.length === 0) return route;
  const responses: Record<string | number, unknown> = { ...route.responses };
  for (const code of codes) {
    const status = PROBLEM_CODES[code].status;
    const current = responses[status] as Declared | undefined;
    if (!current) {
      Object.assign(responses, problemResponses(code));
      // `problemResponses` always adds `internal` (500); keep the route's own 500 if it has one.
      if (route.responses[500]) responses[500] = route.responses[500];
      continue;
    }
    const listed = current[PROBLEM_CODES_EXTENSION];
    if (!listed || listed.includes(code)) continue;
    responses[status] = {
      ...current,
      description: `${String(current.description ?? '')}; \`${code}\`: ${PROBLEM_CODES[code].title}`,
      [PROBLEM_CODES_EXTENSION]: [...listed, code],
    };
  }
  const derived = { ...route, responses };
  authoredOf.set(derived, authoredRoute(route));
  return derived;
};
