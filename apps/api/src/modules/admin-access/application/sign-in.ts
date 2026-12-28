import type { ProblemCode } from '@1minitman/contracts';
import { createHash, randomBytes } from 'node:crypto';
import { FieldEncryptionError, type FieldCipher } from '../../../platform/crypto';
import {
  dummyPasswordHash,
  hashPassword,
  needsRehash,
  verifyPassword,
} from '../../../platform/passwords';
import { looksLikeRecoveryCode, recoveryCodeDigest } from '../domain/recovery-codes';
import { checkPasskey, checkTotp, type CheckResult } from './factor-checks';
import type {
  Caller,
  IssuedAdminSession,
  LoginLimiter,
  PasskeyVerifier,
  SignInAdmin,
  SignInAlerts,
  SignInFactor,
  SignInRepository,
  SignInState,
} from './sign-in-ports';
import { liveValue, type LiveNumber } from '../../../platform/settings';

/*
 * Admin sign-in (MOD-01-API-04b, rules 8–12 and 15, [ADM A02]):
 * 1. e-mail and password → a pending sign-in (5 minutes) and the confirmed factors;
 * 2. a TOTP code, or one recovery code → a session.
 * Every step writes `admin_login_attempts` (rule 9). Failures of either step count towards
 * `admin.login` for the account and address; a running lockout refuses before any check, so a
 * right password during a lockout does not get in (rule 10). No session without a confirmed
 * factor (rule 11).
 */

/**
 * **Recommendation** (GAP-MOD01-17 (a)): an invite token is 32 random bytes in base64url (43
 * characters), made by `MOD-01-API-08`; anything else is refused before any lookup.
 */
export const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** `admin_users.invite_token_hash`: SHA-256 of the token as sent (rule 48). */
export const inviteTokenDigest = (token: string) =>
  new Uint8Array(createHash('sha256').update(token, 'utf8').digest());

/**
 * A new invite token in the form `INVITE_TOKEN` accepts, and the digest to store. The token is
 * sent once and never stored.
 */
export const newInviteToken = () => {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: inviteTokenDigest(token) };
};

/** Invite guesses have no account to name: they count per address under this subject. */
const INVITE_SUBJECT = 'invite:';

export { TOTP_SECRET_COLUMN } from './factor-checks';

/**
 * **Recommendation** (GAP-MOD01-15 (h)): every answer of the password step takes at least this
 * long, so a wrong e-mail and a wrong password cannot be told apart by time (rule 8: ± 50 ms).
 * Above the Argon2id verify time on a staging replica.
 */
export const PASSWORD_STEP_FLOOR_MS = 600;

export type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };

export type PasswordStepResult =
  | {
      ok: true;
      pendingToken: string;
      expiresAt: Date;
      factors: { id: string; kind: SignInFactor['kind']; label: string }[];
      passkeysEnabled: boolean;
      recoveryCodesEnabled: boolean;
    }
  | Refusal;

export type FactorStepResult = { ok: true; session: IssuedAdminSession } | Refusal;

export interface SignInDeps {
  repository: SignInRepository;
  state: SignInState;
  limiter: LoginLimiter;
  cipher: FieldCipher;
  /** The `ip` step of the pipeline for an admin not yet signed in. */
  ipAllowed: (ip: string | null) => Promise<boolean>;
  issueSession: (input: {
    adminId: string;
    factorId: string | null;
    idleMinutes: number;
    caller: Caller;
    /** False for an invite: no factor was checked, so no step-up freshness (rule 6). */
    verified: boolean;
  }) => Promise<IssuedAdminSession>;
  now?: () => Date;
  passwordFloorMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** The password check; tests count its calls to prove rule 8 without a clock. */
  verifyPassword?: (password: string, hash: string) => Promise<boolean>;
  /** A number or a getter (P-1003: `admin.pending_signin_seconds`). */
  pendingSeconds: LiveNumber;
  /** Null when passkeys are not configured: the passkey step answers 503 (TOTP still works). */
  passkeys: PasskeyVerifier | null;
  /** The sign-in alerts (MOD-01-API-09 (a)); none in tools and older tests. */
  alerts?: SignInAlerts;
}

const emailDigest = (email: string) =>
  new Uint8Array(createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest());

export const createSignIn = (deps: SignInDeps) => {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const floor = deps.passwordFloorMs ?? PASSWORD_STEP_FLOOR_MS;
  // P-1151: the admin lane, with its own permit.
  const checkPassword =
    deps.verifyPassword ??
    ((password: string, hash: string) => verifyPassword(password, hash, 'admin'));
  const { repository: repo } = deps;

  const attempt = (
    email: string,
    admin: SignInAdmin | null,
    caller: Caller,
    step: 'password' | 'mfa' | 'invite',
    failureReason: string | null,
  ) =>
    repo.recordAttempt({
      emailHash: emailDigest(email),
      adminId: admin?.id ?? null,
      ip: caller.ip,
      userAgent: caller.userAgent,
      step,
      success: failureReason === null,
      failureReason,
      ipCountry: caller.country ?? null,
    });

  const lockedRefusal = (seconds: number): Refusal => ({
    ok: false,
    code: 'locked',
    details: { until: new Date(now().getTime() + seconds * 1000).toISOString() },
  });

  /** Counts a failure; the refusal to give, with `tries_left` for a wrong code. */
  const failure = async (
    email: string,
    admin: SignInAdmin | null,
    caller: Caller,
    wrong: Refusal,
  ): Promise<Refusal> => {
    const counted = await deps.limiter.fail(email);
    // The failed step is already recorded, so the rules count it (rule 22). They run off the
    // answer's clock, for a known and an unknown e-mail alike (rule 8; P-0914).
    await deps.alerts?.afterFailure({ caller, adminId: admin?.id ?? null });
    if (counted.outcome === 'unavailable') return { ok: false, code: 'dependency_unavailable' };
    if (counted.outcome !== 'allowed') {
      if (admin) {
        const until = new Date(now().getTime() + counted.retryAfterSeconds * 1000);
        await repo.lockoutStarted({ caller, adminId: admin.id, until });
      }
      return lockedRefusal(counted.retryAfterSeconds);
    }
    return wrong.code === 'code_wrong'
      ? { ...wrong, details: { tries_left: counted.remaining } }
      : wrong;
  };

  /** The account's own state, re-checked at every step. */
  const blocked = (admin: SignInAdmin): Refusal | null => {
    // `cause` tells the console which words to show (MOD-01-API-05).
    if (admin.status === 'invited') {
      return { ok: false, code: 'mfa_enrolment_required', details: { cause: 'invited' } };
    }
    if (admin.status !== 'active') return { ok: false, code: 'suspended' };
    // A lock by "This wasn't me" or an admin (rule 23): no new session until it ends, as no
    // request of an existing one is served (the pipeline's status step).
    if (admin.lockedUntil && admin.lockedUntil > now()) {
      return { ok: false, code: 'locked', details: { until: admin.lockedUntil.toISOString() } };
    }
    return null;
  };

  /**
   * Runs `work` holding the account-and-address turn, so the lockout check and the count of a
   * failure happen one request at a time (rule 10 under concurrency). A request that finds the
   * turn taken is refused at once, without any check, and counts nothing.
   */
  const inTurn = async <T>(
    email: string,
    work: () => Promise<T | Refusal>,
  ): Promise<T | Refusal> => {
    const subject = deps.limiter.subject(email);
    const turn = await deps.state.takeTurn(subject);
    if (!turn) return { ok: false, code: 'rate_limited', details: { retry_after_seconds: 1 } };
    try {
      return await work();
    } finally {
      await deps.state.endTurn(subject, turn);
    }
  };

  const passwordStep = async (
    email: string,
    password: string,
    caller: Caller,
  ): Promise<PasswordStepResult> => {
    // The address first: a disallowed address learns nothing about the password (review of #64).
    if (!(await deps.ipAllowed(caller.ip))) {
      await attempt(email, null, caller, 'password', 'ip_not_allowed');
      return { ok: false, code: 'ip_not_allowed' };
    }
    const lockSeconds = await deps.limiter.lockedFor(email);
    if (lockSeconds > 0) {
      await attempt(email, null, caller, 'password', 'locked');
      return lockedRefusal(lockSeconds);
    }
    const admin = await repo.findByEmail(email.trim().toLowerCase());
    // An unknown e-mail, or one with no password yet, is checked against a hash of a random
    // password, so the work done is the same as for a wrong password.
    const hash = admin?.passwordHash ?? (await dummyPasswordHash());
    const right = (await checkPassword(password, hash)) && admin?.passwordHash != null;
    if (!admin || !right) {
      await attempt(email, admin, caller, 'password', admin ? 'wrong_password' : 'unknown_email');
      return failure(email, admin, caller, { ok: false, code: 'invalid_credentials' });
    }
    const refusal = blocked(admin);
    if (refusal) {
      await attempt(email, admin, caller, 'password', refusal.code);
      return refusal;
    }
    const factors = await repo.confirmedFactors(admin.id);
    if (factors.length === 0) {
      await attempt(email, admin, caller, 'password', 'no_factor');
      return { ok: false, code: 'mfa_enrolment_required', details: { cause: 'no_factor' } };
    }
    if (needsRehash(admin.passwordHash!)) {
      await repo.setPasswordHash(admin.id, await hashPassword(password, 'admin'));
    }
    // The time is the one of the row whose hash was just checked, not a later read: a password
    // change that lands from here on makes the factor step refuse this sign-in.
    const pendingToken = await deps.state.begin({
      adminId: admin.id,
      passwordSetAt: admin.passwordSetAt?.getTime() ?? null,
    });
    await attempt(email, admin, caller, 'password', null);
    return {
      ok: true,
      pendingToken,
      expiresAt: new Date(now().getTime() + liveValue(deps.pendingSeconds) * 1000),
      factors: factors.map(({ id, kind, label }) => ({ id, kind, label })),
      passkeysEnabled: deps.passkeys !== null,
      recoveryCodesEnabled: (await repo.recoveryCodesLeft(admin.id)) > 0,
    };
  };

  /** Runs the password step and pads every answer to the same floor (rule 8). */
  const password = async (email: string, pw: string, caller: Caller) => {
    const started = Date.now();
    try {
      return await inTurn(email, () => passwordStep(email, pw, caller));
    } finally {
      const left = floor - (Date.now() - started);
      if (left > 0) await sleep(left);
    }
  };

  /**
   * The shared second step. Order (review of #64): pending sign-in, address, lockout, account
   * state and the idle setting, all before the factor is checked, so a refusal never spends a
   * recovery code; then the check, inside the account-and-address turn; then the session.
   */
  const secondStep = async (
    pendingToken: string | undefined,
    caller: Caller,
    check: (admin: SignInAdmin) => Promise<CheckResult>,
    action: 'admin.session.create' | 'admin.recovery_code.use',
  ): Promise<FactorStepResult> => {
    const pending = pendingToken ? await deps.state.read(pendingToken) : null;
    if (!pending) return { ok: false, code: 'unauthenticated' };
    const admin = await repo.findById(pending.adminId);
    if (!admin) return { ok: false, code: 'unauthenticated' };
    // The password this sign-in proved has since been replaced: the answer of an expired one.
    if ((admin.passwordSetAt?.getTime() ?? null) !== pending.passwordSetAt) {
      await deps.state.end(pendingToken!);
      return { ok: false, code: 'unauthenticated' };
    }
    if (!(await deps.ipAllowed(caller.ip))) {
      await attempt(admin.email, admin, caller, 'mfa', 'ip_not_allowed');
      return { ok: false, code: 'ip_not_allowed' };
    }
    return inTurn<{ ok: true; session: IssuedAdminSession }>(admin.email, async () => {
      const lockSeconds = await deps.limiter.lockedFor(admin.email);
      if (lockSeconds > 0) {
        await attempt(admin.email, admin, caller, 'mfa', 'locked');
        return lockedRefusal(lockSeconds);
      }
      const refusal = blocked(admin);
      if (refusal) {
        await attempt(admin.email, admin, caller, 'mfa', refusal.code);
        return refusal;
      }
      const idleMinutes = await repo.idleMinutes();
      // Without the idle setting no session can be timed: refuse rather than guess (rule 18).
      if (idleMinutes === null) {
        await attempt(admin.email, admin, caller, 'mfa', 'idle_setting_missing');
        return { ok: false, code: 'dependency_unavailable' };
      }
      let passed: CheckResult;
      try {
        passed = await check(admin);
      } catch (error) {
        // No key, KMS down or a damaged value: the factor cannot be checked (review of #64).
        if (!(error instanceof FieldEncryptionError)) throw error;
        await attempt(admin.email, admin, caller, 'mfa', 'field_encryption');
        return { ok: false, code: 'dependency_unavailable' };
      }
      if (typeof passed === 'string') {
        await attempt(admin.email, admin, caller, 'mfa', passed);
        return failure(admin.email, admin, caller, { ok: false, code: 'code_wrong' });
      }
      const session = await deps.issueSession({
        adminId: admin.id,
        factorId: passed.factorId,
        idleMinutes,
        caller,
        verified: true,
      });
      // The pending sign-in was read once, before the factor check. A revoke-all that landed
      // during the check ended it without touching this session, which did not exist yet
      // (review of #113). So it is read again now that the session does: revoke-all writes its
      // mark before it ends sessions, so either this read sees the mark, or the session was
      // already there for the revoke-all to end. The password is read again for the same
      // reason (review of #123): a change that was being written during the check is waited
      // for and seen here, and one that starts later ends this session with the others.
      if (
        !(await deps.state.read(pendingToken!)) ||
        (await repo.settledPasswordSetAt(admin.id)) !== pending.passwordSetAt
      ) {
        await repo.endVoidedSession({
          caller,
          adminId: admin.id,
          sessionId: session.sessionId,
          at: now(),
        });
        await attempt(admin.email, admin, caller, 'mfa', 'pending_ended');
        return { ok: false, code: 'unauthenticated' };
      }
      await repo.completeSignIn({
        caller,
        adminId: admin.id,
        sessionId: session.sessionId,
        factorId: passed.factorId,
        action,
        at: now(),
        ...(passed.signCount === undefined ? {} : { signCount: passed.signCount }),
      });
      await deps.state.end(pendingToken!);
      await attempt(admin.email, admin, caller, 'mfa', null);
      await deps.alerts?.afterSignIn({
        caller,
        adminId: admin.id,
        sessionId: session.sessionId,
        at: now(),
      });
      return { ok: true, session };
    });
  };

  const totp = (pendingToken: string | undefined, factorId: string, code: string, caller: Caller) =>
    secondStep(
      pendingToken,
      caller,
      async (admin) =>
        checkTotp(
          { cipher: deps.cipher, state: deps.state, now: now() },
          await repo.confirmedFactors(admin.id),
          factorId,
          code,
        ),
      'admin.session.create',
    );

  const recoveryCode = (pendingToken: string | undefined, code: string, caller: Caller) =>
    secondStep(
      pendingToken,
      caller,
      async (admin) =>
        looksLikeRecoveryCode(code) &&
        (await repo.consumeRecoveryCode(admin.id, recoveryCodeDigest(code), caller.ip))
          ? { factorId: null }
          : 'wrong_recovery_code',
      'admin.recovery_code.use',
    );

  /** The challenge of a passkey sign-in lives with its pending sign-in. */
  const signInChallengeKey = (pendingToken: string) => `signin:${pendingToken}`;

  /**
   * Passkey step, part 1: request options for the account's own passkeys. Checks nothing secret,
   * so nothing is counted; the address is still checked first.
   */
  const passkeyOptions = async (
    pendingToken: string | undefined,
    caller: Caller,
  ): Promise<{ ok: true; options: object } | Refusal> => {
    if (!deps.passkeys) return { ok: false, code: 'dependency_unavailable' };
    const pending = pendingToken ? await deps.state.read(pendingToken) : null;
    if (!pending) return { ok: false, code: 'unauthenticated' };
    if (!(await deps.ipAllowed(caller.ip))) return { ok: false, code: 'ip_not_allowed' };
    const passkeys = (await repo.confirmedFactors(pending.adminId)).flatMap((f) =>
      f.kind === 'webauthn' && f.passkey ? [f.passkey] : [],
    );
    const { options, challenge } = await deps.passkeys.authenticationOptions(passkeys);
    await deps.state.putChallenge(signInChallengeKey(pendingToken!), challenge);
    return { ok: true, options };
  };

  /**
   * Passkey step, part 2 (rule 13): the assertion, with user verification, against the
   * challenge of this pending sign-in (used once). A counter that did not go up refuses and
   * raises `passkey_anomaly`; a counter of 0 on both sides is an authenticator without one.
   */
  const passkey = (pendingToken: string | undefined, response: unknown, caller: Caller) => {
    const verifier = deps.passkeys;
    if (!verifier) {
      return Promise.resolve<FactorStepResult>({ ok: false, code: 'dependency_unavailable' });
    }
    return secondStep(
      pendingToken,
      caller,
      async (admin) =>
        checkPasskey(
          { verifier, repository: repo, caller },
          admin.id,
          await repo.confirmedFactors(admin.id),
          await deps.state.takeChallenge(signInChallengeKey(pendingToken!)),
          response,
        ),
      'admin.session.create',
    );
  };

  /**
   * Rule 16: an invite link → an enrolment session (no factor; the admin stays `invited` until a
   * factor is confirmed). The token is spent on first use. Wrong or expired tokens count on
   * `admin.login` for the address, under the same turn as sign-in, and all get one answer.
   */
  const acceptInvite = async (token: string, caller: Caller): Promise<FactorStepResult> => {
    if (!(await deps.ipAllowed(caller.ip))) {
      await attempt('', null, caller, 'invite', 'ip_not_allowed');
      return { ok: false, code: 'ip_not_allowed' };
    }
    return inTurn<{ ok: true; session: IssuedAdminSession }>(INVITE_SUBJECT, async () => {
      const lockSeconds = await deps.limiter.lockedFor(INVITE_SUBJECT);
      if (lockSeconds > 0) {
        await attempt('', null, caller, 'invite', 'locked');
        return lockedRefusal(lockSeconds);
      }
      const idleMinutes = await repo.idleMinutes();
      if (idleMinutes === null) return { ok: false, code: 'dependency_unavailable' };
      const admin = INVITE_TOKEN.test(token)
        ? await repo.acceptInvite({ caller, tokenHash: inviteTokenDigest(token), at: now() })
        : null;
      if (!admin) {
        await attempt('', null, caller, 'invite', 'invite_invalid');
        return failure(INVITE_SUBJECT, null, caller, { ok: false, code: 'expired' });
      }
      const session = await deps.issueSession({
        adminId: admin.id,
        factorId: null,
        idleMinutes,
        caller,
        verified: false,
      });
      await attempt(admin.email, admin, caller, 'invite', null);
      return { ok: true, session };
    });
  };

  return { password, totp, recoveryCode, passkeyOptions, passkey, acceptInvite };
};

export type SignIn = ReturnType<typeof createSignIn>;
