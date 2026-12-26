import type { ProblemCode } from '@1minitman/contracts';
import type { AdminPrincipal, MemberPrincipal } from '../auth/principals';
import type { Logger } from '../logger';

/**
 * The problem a request was answered with (P-1088, TRX-864), set by `problemResponse`, the one
 * place every problem passes, whether thrown or answered directly. It feeds the request's log
 * line (1MM-STD-13 section 7.3), Sentry (section 7.5) and the rollup's `error_code`.
 */
export interface RequestProblem {
  code: ProblemCode;
  status: number;
  /**
   * Log-only members (`admin_id`, `admin_session_id`, `session_id`): ids from the server's own
   * session context, never from the request. They go on the log line only: never into the
   * response body or Sentry.
   */
  fields?: Record<string, string>;
  /** A 5xx that describes a state, not a fault: logged at `info`, not sent to Sentry. */
  expected: boolean;
  /** The error that was thrown, when one was. */
  error?: unknown;
}

/** Per-request variables set by middleware and read by handlers. */
export interface AppVariables {
  requestId: string;
  logger: Logger;
  /**
   * The caller's address, set by `originLock()`: `CF-Connecting-IP` outside `local`. Read it with
   * `clientIp(c)`.
   */
  clientIp?: string;
  /** Set by `requireMember()`; read it with `currentMember(c)`. */
  member?: MemberPrincipal;
  /** Set by `requireAdmin()`; read it with `currentAdmin(c)`. */
  admin?: AdminPrincipal;
  /** Set by `requireIfMatch()`: the entity tag of `If-Match`; read it with `expectedVersion(c)`. */
  ifMatch?: string;
  /**
   * Cloudflare's visitor city (`cf-ipcity`), set by `edgeCity()` only where the deployment trusts
   * the edge to have written it (`TRUST_EDGE_CITY_HEADER`, TRX-182). Display only.
   */
  edgeCity?: string;
  /** Set by `problemResponse`; read it with `currentProblem(c)`. */
  problem?: RequestProblem;
}
export type AppEnv = { Variables: AppVariables };
