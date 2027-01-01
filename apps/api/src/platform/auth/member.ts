import {
  type AccountStatus,
  DEFAULT_MEMBER_STATUSES,
  memberStatusRefusal,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { ProblemError } from '../errors';
import type { AppEnv } from '../http/context';
import { problemResponse } from '../http/problem';
import type { MemberPrincipal } from './principals';
import { errorLabel } from '../logger';

/*
 * Member auth skeleton (MOD-00 plan section 4.1, behaviour 3; [TR §8.1], [TR §8.2],
 * 1MM-ADR-0007). MOD-03 (MOD-03-API-02) supplies the real implementations of the ports below:
 * EdDSA access-token verification, the re-auth window and the code that writes the denylist.
 * Until then the composition root wires `denyAllMemberAuthPorts()` and every guarded route
 * answers 401.
 */

/** Verifies a member access token (a 15-minute EdDSA JWT). MOD-03 implements it. */
export interface AccessTokenVerifier {
  /**
   * The principal for a valid, unexpired token signed by a current key; `null` for any token
   * that is malformed, expired, wrongly signed or otherwise not acceptable. Throw only for an
   * internal failure, which becomes a 500.
   */
  verify(token: string): Promise<MemberPrincipal | null>;
}

/** Immediate revocation: Redis `sess:deny:{session}` ([TR §8.1], [DD §14]). */
export interface SessionDenyList {
  /** True when the session was revoked. Rejects when the store cannot answer. */
  isDenied(sessionId: string): Promise<boolean>;
}

/** The `M+` auth class: re-authenticated within the window of [TR §8.2]. MOD-03 implements it. */
export interface RecentAuthCheck {
  /** True when the member re-authenticated on this session within the re-auth window. */
  isRecent(principal: MemberPrincipal): Promise<boolean>;
}

/**
 * How the member re-authenticated (MOD-03's `POST /v1/auth/reauth`, rule 25), stored as the window's value
 * so a route that records it can read it (MOD-16-API-04, plan rule 13; ruling Q2 of 16 Dec 2026).
 */
export const REAUTH_METHODS = ['password', 'email_code'] as const;
export type ReauthMethod = (typeof REAUTH_METHODS)[number];

/**
 * The method of an open window: `unknown` for a window that names none (written before the method
 * was stored, value `1`, or opened without one), null when no window is open.
 */
export type ReauthWindowMethod = ReauthMethod | 'unknown';

/** Reads the window's value; any value that is not a known method is `unknown`. */
export const reauthMethodOf = (value: string | null | undefined): ReauthWindowMethod | null => {
  if (value === null || value === undefined) return null;
  return (REAUTH_METHODS as readonly string[]).includes(value)
    ? (value as ReauthMethod)
    : 'unknown';
};

/** `account_status_t` [SQL]; the guard's statuses and refusals live in contracts (P-0604). */
export type { AccountStatus };

/**
 * `users.status` of the signed-in member, read on every guarded request with no cache, so a
 * suspension bites on the next call (GAP-MOD03-63). `null` when there is no such account.
 * Rejects when the database cannot answer; the guard then fails closed with 503.
 *
 * P-1395 (TRX-1170): given the token's session, the same read also says whether that session was
 * revoked (`session_ended`), so the database, not only the Redis deny list, refuses a revoked
 * session: a deny-list write that fails after the revoke commits cannot leave the token usable.
 * One query, two primary-key lookups; no extra round trip.
 */
export interface AccountStatusReader {
  statusOf(memberId: string, sessionId?: string): Promise<AccountStatus | 'session_ended' | null>;
}

/**
 * Whether a session was revoked in the database (P-1395): the realtime gateway's check beside
 * the deny list, at the handshake and each heartbeat. Rejects when the database cannot answer.
 */
export interface SessionRevocationReader {
  isRevoked(sessionId: string): Promise<boolean>;
}

/** `ck_restr_scope`'s five scopes (MOD-05 rule 9). */
export type RestrictionScope =
  'new_conversations' | 'direct_specs' | 'group_posts' | 'discovery' | 'spotlight';

/**
 * The live restriction of a restricted member (MOD-05-API-05, TRX-214): its scopes and end, or
 * null when none is live. Read with no cache, like the status; rejects when the database cannot
 * answer, and the guard then fails closed with 503.
 */
export interface RestrictionReader {
  liveRestriction(
    memberId: string,
  ): Promise<{ scope: readonly RestrictionScope[]; endsAt: string | null } | null>;
}

export interface MemberAuthPorts {
  tokens: AccessTokenVerifier;
  denyList: SessionDenyList;
  recentAuth: RecentAuthCheck;
  accountStatus: AccountStatusReader;
  /** MOD-05: absent, a route that names a restricted scope refuses a restricted member (503). */
  restrictions?: RestrictionReader;
}

/**
 * What every member route accepts unless it widens the list (GAP-MOD03-62), and the answer for a
 * status a route does not accept (rule 26). Both are the contracts' own objects, so each route's
 * declared problems (`memberGuardProblems`) and the guard's answers cannot fork (P-0604).
 */
export { DEFAULT_MEMBER_STATUSES };
export const statusRefusal = memberStatusRefusal;

export interface RequireMemberOptions {
  /** The account statuses this route accepts; default `DEFAULT_MEMBER_STATUSES`. */
  allow?: readonly AccountStatus[];
  /**
   * The restriction scope this route belongs to (MOD-05 rule 9): a restricted member whose live
   * restriction covers it gets 403 `restricted` (`cause` the scope, `until` its end). Others pass,
   * so a restricted member still replies in existing chats.
   */
  restrictedScope?: RestrictionScope;
}

/** Deny by default: no token verifies and no session counts as recently re-authenticated. */
export const denyAllMemberAuthPorts = (): MemberAuthPorts => ({
  tokens: { verify: () => Promise.resolve(null) },
  denyList: { isDenied: () => Promise.resolve(true) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve(null) },
});

const BEARER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

/** The token of an `Authorization: Bearer <token>` header (RFC 6750 syntax), or undefined. */
export const bearerToken = (header: string | undefined): string | undefined =>
  header ? BEARER.exec(header.trim())?.[1] : undefined;

export interface MemberGuards {
  /**
   * Accepts only a valid member access token whose session is not on the denylist, and puts the
   * principal in context (`currentMember(c)`). 401 `unauthenticated` with no or a bad token,
   * 401 `session_expired` for a revoked session, 503 `dependency_unavailable` when the denylist
   * cannot be read (fail closed, GAP-MOD00-17). Then the account status must be one the route
   * accepts (`allow`, default active and restricted); otherwise `statusRefusal(status)`, and 503
   * when the status cannot be read (GAP-MOD03-62, GAP-MOD03-63).
   */
  requireMember: (options?: RequireMemberOptions) => ReturnType<typeof createMiddleware<AppEnv>>;
  /**
   * For `M+` routes, after `requireMember()`: 403 `reauth_required` outside the window, 503
   * `dependency_unavailable` when the window cannot be read (fail closed, as for the denylist).
   */
  requireRecentAuth: () => ReturnType<typeof createMiddleware<AppEnv>>;
}

export const createMemberGuards = (ports: MemberAuthPorts): MemberGuards => ({
  requireMember: (options = {}) => {
    const allow = new Set(options.allow ?? DEFAULT_MEMBER_STATUSES);
    return createMiddleware<AppEnv>(async (c, next) => {
      const token = bearerToken(c.req.header('authorization'));
      if (!token) return problemResponse(c, 'unauthenticated');
      const principal = await ports.tokens.verify(token);
      if (!principal) return problemResponse(c, 'unauthenticated');

      let denied: boolean;
      try {
        denied = await ports.denyList.isDenied(principal.sessionId);
      } catch (error) {
        c.get('logger').error('session denylist unavailable, refusing request', {
          error: errorLabel(error),
        });
        return problemResponse(c, 'dependency_unavailable');
      }
      if (denied) return problemResponse(c, 'session_expired');

      let status: AccountStatus | 'session_ended' | null;
      try {
        status = await ports.accountStatus.statusOf(principal.memberId, principal.sessionId);
      } catch (error) {
        c.get('logger').error('account status unavailable, refusing request', {
          error: errorLabel(error),
        });
        return problemResponse(c, 'dependency_unavailable');
      }
      // P-1395: revoked in the database, whatever the deny list said.
      if (status === 'session_ended') return problemResponse(c, 'session_expired');
      if (!status || !allow.has(status)) return problemResponse(c, statusRefusal(status));

      if (options.restrictedScope && status === 'restricted') {
        let live: Awaited<ReturnType<RestrictionReader['liveRestriction']>>;
        try {
          if (!ports.restrictions) throw new Error('no restriction reader');
          live = await ports.restrictions.liveRestriction(principal.memberId);
        } catch (error) {
          c.get('logger').error('restriction unavailable, refusing request', {
            error: errorLabel(error),
          });
          return problemResponse(c, 'dependency_unavailable');
        }
        if (live?.scope.includes(options.restrictedScope)) {
          return problemResponse(c, 'restricted', {
            cause: options.restrictedScope,
            ...(live.endsAt ? { until: live.endsAt } : {}),
          });
        }
      }

      c.set('member', principal);
      return next();
    });
  },

  requireRecentAuth: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      const principal = c.get('member');
      if (!principal) return problemResponse(c, 'unauthenticated');
      let recent: boolean;
      try {
        recent = await ports.recentAuth.isRecent(principal);
      } catch (error) {
        c.get('logger').error('re-auth window unavailable, refusing request', {
          error: errorLabel(error),
        });
        return problemResponse(c, 'dependency_unavailable');
      }
      if (!recent) return problemResponse(c, 'reauth_required');
      return next();
    }),
});

/** The member `requireMember()` put in context. Throws 401 on a route without the guard. */
export const currentMember = (c: Context<AppEnv>): MemberPrincipal => {
  const principal = c.get('member');
  if (!principal) throw new ProblemError('unauthenticated');
  return principal;
};
