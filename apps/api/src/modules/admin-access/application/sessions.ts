import type { ProblemCode } from '@1minitman/contracts';
import { FieldEncryptionError, type FieldCipher } from '../../../platform/crypto';
import { sessionState, sessionTimes, type SessionState } from '../domain/session';
import { checkPasskey, checkTotp, type CheckResult } from './factor-checks';
import type {
  Caller,
  LoginLimiter,
  PasskeyVerifier,
  SignInRepository,
  SignInState,
} from './sign-in-ports';

/*
 * Step-up, keep-alive and own sessions (MOD-01-API-05, rules 6 and 18–20, [ADM A03]).
 * Step-up checks a second factor on a live session: never a password (rule 6). Wrong codes count
 * on `admin.login` for the account and address, under the same turn as sign-in, so step-up is
 * not a way round the sign-in lockout (rule 10).
 */

export interface SessionRow {
  id: string;
  mfaFactorId: string | null;
  reauthAt: Date | null;
  createdAt: Date;
  idleExpiresAt: Date;
  expiresAt: Date;
}

export interface OwnSessionRow {
  id: string;
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  revokeReason: string | null;
  ip: string | null;
  ipCountry: string | null;
  ipCity: string | null;
  userAgent: string | null;
  factorKind: 'totp' | 'webauthn' | null;
  factorLabel: string | null;
}

export interface AdminSessionRow extends OwnSessionRow {
  adminId: string;
  adminDisplayName: string;
  /** Read to be masked by the route; never sent as it is. */
  adminEmail: string;
}

/** The filters of `GET /admin-sessions`, joined with "and". */
export interface SessionListFilter {
  adminId?: string;
  live?: boolean;
  status?: SessionState;
}

/** One row of the sign-in log; the id is a bigint carried as text. */
export interface LoginAttemptRow {
  id: string;
  createdAt: Date;
  adminId: string | null;
  /** `admin_users.display_name`; null when there is no admin id (GAP-MOD01-66). */
  adminDisplayName: string | null;
  step: 'password' | 'mfa' | 'invite';
  success: boolean;
  failureReason: string | null;
  ip: string | null;
  ipCountry: string | null;
  ipCity: string | null;
  userAgent: string | null;
}

/**
 * The filters of `GET /admin-login-attempts` (GAP-MOD01-64, TRX-201), joined with "and": `from`
 * inclusive, `to` exclusive; `network` is an address or CIDR block the attempt's address lies in.
 */
export interface LoginAttemptFilter {
  adminId?: string;
  success?: boolean;
  step?: LoginAttemptRow['step'];
  from?: Date;
  to?: Date;
  network?: string;
}

/** A permission route's caller: who, under which permission, and why (rules 5 and 37). */
export interface Authority {
  caller: Caller;
  adminId: string;
  sessionId: string;
  permissionKey: string;
  reason: string;
}

export interface SessionListQuery {
  limit: number;
  cursor?: string;
  sort: string;
}

export interface SessionPage<T> {
  items: T[];
  next_cursor: string | null;
  prev_cursor: string | null;
  has_more: boolean;
}

interface Who {
  caller: Caller;
  adminId: string;
  sessionId: string;
}

export interface SessionRepository {
  /** `admin.reauth_window_minutes` held to its bounds (P-1043 (TRX-819)), or null when missing or unreadable. */
  reauthWindowMinutes(): Promise<number | null>;
  session(sessionId: string): Promise<SessionRow | null>;
  /** Sets `mfa_verified_at` and `reauth_at`, marks the factor used; `admin.stepup.success`. */
  stepUpSucceeded(input: Who & { factorId: string; signCount?: number; at: Date }): Promise<void>;
  /** `admin.stepup.fail` with the failure reason. */
  stepUpFailed(input: Who & { reason: string }): Promise<void>;
  /** Whether a session is live at `at` (the stream filter, MOD-01-API-05c). */
  sessionLive(sessionId: string, at: Date): Promise<boolean>;
  /** Moves a live session's idle expiry; null when the session is no longer live. */
  keepAlive(sessionId: string, idleExpiresAt: Date, at: Date): Promise<Date | null>;
  /** The admin's newest sessions, live ones first. */
  ownSessions(adminId: string, at: Date): Promise<OwnSessionRow[]>;
  /** `GET /admin-sessions`: one keyset page. */
  listSessions(
    query: SessionListQuery,
    filter: SessionListFilter,
    at: Date,
  ): Promise<SessionPage<AdminSessionRow>>;
  /** `GET /admin-login-attempts`: one keyset page of the sign-in log. */
  listLoginAttempts(
    query: SessionListQuery,
    filter: LoginAttemptFilter,
  ): Promise<SessionPage<LoginAttemptRow>>;
  /** Ends any admin's live session (`admin.session.revoke`, reason `admin`). */
  revokeAny(input: {
    authority: Authority;
    targetId: string;
    at: Date;
  }): Promise<{ adminId: string } | 'not_found' | 'ended'>;
  /**
   * Ends every live session of an admin except the caller's own (`admin.sessions.revoke_all`).
   * The ended ids; null when there is no such admin.
   */
  revokeAllFor(input: {
    authority: Authority;
    adminId: string;
    at: Date;
  }): Promise<string[] | null>;
  /**
   * Ends every live session of the caller except the one that asks (TRX-113): one
   * `admin.sessions.revoke_all` entry with the count, as for revoke-all. The ended ids.
   */
  revokeOwnOthers(input: Who & { at: Date }): Promise<string[]>;
  /** Ends one of the admin's own live sessions (`admin.session.revoke`). */
  revokeOwn(
    input: Who & { targetId: string; at: Date },
  ): Promise<'revoked' | 'not_found' | 'ended'>;
}

export interface SessionsDeps {
  repository: SessionRepository;
  signIn: Pick<
    SignInRepository,
    'findById' | 'confirmedFactors' | 'passkeyAnomaly' | 'lockoutStarted' | 'idleMinutes'
  >;
  state: Pick<
    SignInState,
    'takeTurn' | 'endTurn' | 'claimTotpStep' | 'putChallenge' | 'takeChallenge' | 'voidPending'
  >;
  cipher: FieldCipher;
  /** Null when passkeys are not configured: passkey step-up answers 503. */
  passkeys: PasskeyVerifier | null;
  /** After sessions end: tells the admin's open tabs (`session.revoked`, MOD-01-API-05c). */
  sessionsEnded?: SessionsEnded;
  now?: () => Date;
}

/**
 * Announces that some of an admin's sessions have ended. Called after the commit (PostgreSQL
 * first, then pub/sub, [TR §4.2]); a failure is swallowed, because the write stands and the
 * ended session is refused on its next request anyway (the console also polls every 30 s).
 */
export type SessionsEnded = (adminId: string) => Promise<void>;

export const announcer =
  (sessionsEnded: SessionsEnded | undefined) =>
  async (adminId: string): Promise<void> => {
    await sessionsEnded?.(adminId).catch(() => undefined);
  };

type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };

export type StepUpInput = { factorId: string; code: string } | { webauthn: unknown };

/** The challenge of a passkey step-up lives with the session. */
const stepUpChallengeKey = (sessionId: string) => `stepup:${sessionId}`;

export const createSessions = (deps: SessionsDeps) => {
  const now = deps.now ?? (() => new Date());
  const { repository: repo, signIn } = deps;
  const announce = announcer(deps.sessionsEnded);

  const lockedRefusal = (seconds: number): Refusal => ({
    ok: false,
    code: 'locked',
    details: { until: new Date(now().getTime() + seconds * 1000).toISOString() },
  });

  /** Part 1 of a passkey step-up: options for the admin's own passkeys. */
  const stepUpOptions = async (
    adminId: string,
    sessionId: string,
  ): Promise<{ ok: true; options: object } | Refusal> => {
    if (!deps.passkeys) return { ok: false, code: 'dependency_unavailable' };
    const passkeys = (await signIn.confirmedFactors(adminId)).flatMap((f) =>
      f.kind === 'webauthn' && f.passkey ? [f.passkey] : [],
    );
    const { options, challenge } = await deps.passkeys.authenticationOptions(passkeys);
    await deps.state.putChallenge(stepUpChallengeKey(sessionId), challenge);
    return { ok: true, options };
  };

  /** Rule 6: a TOTP code or a passkey → `reauth_at` now; the answer says until when. */
  const stepUp = async (
    who: Who,
    input: StepUpInput,
    limiter: LoginLimiter,
  ): Promise<{ ok: true; reauthUntil: Date } | Refusal> => {
    const admin = await signIn.findById(who.adminId);
    if (!admin) return { ok: false, code: 'unauthenticated' };
    const verifier = deps.passkeys;
    if ('webauthn' in input && !verifier) return { ok: false, code: 'dependency_unavailable' };
    const subject = limiter.subject(admin.email);
    const turn = await deps.state.takeTurn(subject);
    if (!turn) return { ok: false, code: 'rate_limited', details: { retry_after_seconds: 1 } };
    try {
      const lockSeconds = await limiter.lockedFor(admin.email);
      if (lockSeconds > 0) {
        // Refused without a check, but still on the record (review of #76).
        await repo.stepUpFailed({ ...who, reason: 'locked' });
        return lockedRefusal(lockSeconds);
      }
      const minutes = await repo.reauthWindowMinutes();
      if (minutes === null) return { ok: false, code: 'dependency_unavailable' };
      const factors = await signIn.confirmedFactors(admin.id);
      let passed: CheckResult;
      try {
        passed =
          'webauthn' in input
            ? await checkPasskey(
                { verifier: verifier!, repository: signIn, caller: who.caller },
                admin.id,
                factors,
                await deps.state.takeChallenge(stepUpChallengeKey(who.sessionId)),
                input.webauthn,
              )
            : await checkTotp(
                { cipher: deps.cipher, state: deps.state, now: now() },
                factors,
                input.factorId,
                input.code,
              );
      } catch (error) {
        if (!(error instanceof FieldEncryptionError)) throw error;
        await repo.stepUpFailed({ ...who, reason: 'field_encryption' });
        return { ok: false, code: 'dependency_unavailable' };
      }
      if (typeof passed === 'string' || passed.factorId === null) {
        await repo.stepUpFailed({ ...who, reason: typeof passed === 'string' ? passed : 'none' });
        const counted = await limiter.fail(admin.email);
        if (counted.outcome === 'unavailable') return { ok: false, code: 'dependency_unavailable' };
        if (counted.outcome !== 'allowed') {
          const until = new Date(now().getTime() + counted.retryAfterSeconds * 1000);
          await signIn.lockoutStarted({ caller: who.caller, adminId: admin.id, until });
          return lockedRefusal(counted.retryAfterSeconds);
        }
        return { ok: false, code: 'code_wrong', details: { tries_left: counted.remaining } };
      }
      const at = now();
      await repo.stepUpSucceeded({
        ...who,
        factorId: passed.factorId,
        at,
        ...(passed.signCount === undefined ? {} : { signCount: passed.signCount }),
      });
      return { ok: true, reauthUntil: new Date(at.getTime() + minutes * 60_000) };
    } finally {
      await deps.state.endTurn(subject, turn);
    }
  };

  /** Rule 18: the idle expiry moves to now + `admin.session_idle_minutes`, capped by the end. */
  const keepAlive = async (
    sessionId: string,
  ): Promise<{ ok: true; idleExpiresAt: Date; expiresAt: Date } | Refusal> => {
    const minutes = await signIn.idleMinutes();
    if (minutes === null) return { ok: false, code: 'dependency_unavailable' };
    const session = await repo.session(sessionId);
    if (!session) return { ok: false, code: 'unauthenticated' };
    const at = now();
    const { idleExpiresAt } = sessionTimes(at, minutes, session.createdAt);
    const moved = await repo.keepAlive(sessionId, idleExpiresAt, at);
    if (!moved) return { ok: false, code: 'session_expired' };
    return { ok: true, idleExpiresAt: moved, expiresAt: session.expiresAt };
  };

  const ownSessions = async (adminId: string, sessionId: string) => {
    const at = now();
    return (await repo.ownSessions(adminId, at)).map((row) => ({
      ...row,
      status: sessionState(row, at) as SessionState,
      isCurrent: row.id === sessionId,
    }));
  };

  const revokeOwn = async (who: Who, targetId: string): Promise<{ ok: true } | Refusal> => {
    const result = await repo.revokeOwn({ ...who, targetId, at: now() });
    if (result === 'not_found') return { ok: false, code: 'not_found' };
    if (result === 'ended') return { ok: false, code: 'illegal_state' };
    await announce(who.adminId);
    return { ok: true };
  };

  /**
   * "Sign out my other sessions" (TRX-113, GAP-MOD01-26 (c)). As revoke-all does, the sign-ins
   * that have passed the password step end first, so none becomes a session a moment later.
   */
  const revokeOwnOthers = async (who: Who): Promise<{ ok: true; revoked: number }> => {
    await deps.state.voidPending(who.adminId);
    const ended = await repo.revokeOwnOthers({ ...who, at: now() });
    if (ended.length > 0) await announce(who.adminId);
    return { ok: true, revoked: ended.length };
  };

  const listSessions = async (query: SessionListQuery, filter: SessionListFilter) => {
    const at = now();
    const page = await repo.listSessions(query, filter, at);
    return { ...page, items: page.items.map((row) => ({ ...row, status: sessionState(row, at) })) };
  };

  /** Rule 21: a reason and step-up (checked by the route), no approval. */
  const revokeAny = async (
    authority: Authority,
    targetId: string,
  ): Promise<{ ok: true } | Refusal> => {
    const result = await repo.revokeAny({ authority, targetId, at: now() });
    if (result === 'not_found') return { ok: false, code: 'not_found' };
    if (result === 'ended') return { ok: false, code: 'illegal_state' };
    await announce(result.adminId);
    return { ok: true };
  };

  const revokeAll = async (
    authority: Authority,
    adminId: string,
  ): Promise<{ ok: true; revoked: number } | Refusal> => {
    // First the sign-ins that have passed the password step and not yet the second factor
    // (GAP-MOD01-24): after this none of them can become a session. Then the sessions; one
    // created a moment before the mark is ended here.
    await deps.state.voidPending(adminId);
    const ended = await repo.revokeAllFor({ authority, adminId, at: now() });
    if (!ended) return { ok: false, code: 'not_found' };
    if (ended.length > 0) await announce(adminId);
    return { ok: true, revoked: ended.length };
  };

  return {
    stepUpOptions,
    stepUp,
    keepAlive,
    ownSessions,
    revokeOwn,
    revokeOwnOthers,
    listSessions,
    listLoginAttempts: (query: SessionListQuery, filter: LoginAttemptFilter = {}) =>
      repo.listLoginAttempts(query, filter),
    revokeAny,
    revokeAll,
  };
};

export type Sessions = ReturnType<typeof createSessions>;
