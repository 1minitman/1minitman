import type { ProblemCode } from '@1minitman/contracts';
import { createHash } from 'node:crypto';
import { FieldEncryptionError, type FieldCipher } from '../../../platform/crypto';
import {
  dummyPasswordHash,
  hashPassword,
  needsRehash,
  verifyPassword,
} from '../../../platform/passwords';
import { looksLikeRecoveryCode, recoveryCodeDigest } from '../domain/recovery-codes';
import { matchTotp } from '../domain/totp';
import type {
  Caller,
  IssuedAdminSession,
  LoginLimiter,
  PasskeyVerifier,
  SignInAdmin,
  SignInFactor,
  SignInRepository,
  SignInState,
} from './sign-in-ports';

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

/** Invite guesses have no account to name: they count per address under this subject. */
const INVITE_SUBJECT = 'invite:';

export const TOTP_SECRET_COLUMN = 'admin_mfa_factors.totp_secret_enc';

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
  }) => Promise<IssuedAdminSession>;
  now?: () => Date;
  passwordFloorMs?: number;
  sleep?: (ms: number) => Promise<void>;
  pendingSeconds: number;
  /** Null when passkeys are not configured: the passkey step answers 503 (TOTP still works). */
  passkeys: PasskeyVerifier | null;
}

/** What a factor check gives: the factor that passed, or the failure reason for the attempt row. */
type CheckResult = { factorId: string | null; signCount?: number } | string;

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const emailDigest = (email: string) =>
  new Uint8Array(createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest());

export const createSignIn = (deps: SignInDeps) => {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const floor = deps.passwordFloorMs ?? PASSWORD_STEP_FLOOR_MS;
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
    if (admin.status === 'invited') return { ok: false, code: 'mfa_enrolment_required' };
    if (admin.status !== 'active') return { ok: false, code: 'suspended' };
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
    const right = (await verifyPassword(password, hash)) && admin?.passwordHash != null;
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
      return { ok: false, code: 'mfa_enrolment_required' };
    }
    if (needsRehash(admin.passwordHash!)) {
      await repo.setPasswordHash(admin.id, await hashPassword(password));
    }
    const pendingToken = await deps.state.begin({ adminId: admin.id });
    await attempt(email, admin, caller, 'password', null);
    return {
      ok: true,
      pendingToken,
      expiresAt: new Date(now().getTime() + deps.pendingSeconds * 1000),
      factors: factors.map(({ id, kind, label }) => ({ id, kind, label })),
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
      });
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
      return { ok: true, session };
    });
  };

  const totp = (pendingToken: string | undefined, factorId: string, code: string, caller: Caller) =>
    secondStep(
      pendingToken,
      caller,
      async (admin) => {
        const factor = (await repo.confirmedFactors(admin.id)).find(
          (f) => f.id === factorId && f.kind === 'totp' && f.totpSecretEnc,
        );
        if (!factor) return 'wrong_totp';
        const secret = await deps.cipher.decrypt(
          TOTP_SECRET_COLUMN,
          factor.id,
          factor.totpSecretEnc!,
        );
        try {
          const step = matchTotp(secret, code, now());
          if (step === null) return 'wrong_totp';
          return (await deps.state.claimTotpStep(factor.id, step))
            ? { factorId: factor.id }
            : 'wrong_totp';
        } finally {
          secret.fill(0);
        }
      },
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
      async (admin) => {
        const challenge = await deps.state.takeChallenge(signInChallengeKey(pendingToken!));
        if (!challenge) return 'passkey_no_challenge';
        const id = verifier.credentialIdOf(response);
        const factor = id
          ? (await repo.confirmedFactors(admin.id)).find(
              (f) => f.kind === 'webauthn' && f.passkey && sameBytes(f.passkey.id, id),
            )
          : undefined;
        if (!factor?.passkey) return 'wrong_passkey';
        const verified = await verifier.verifyAuthentication({
          response,
          challenge,
          credential: factor.passkey,
        });
        if (!verified) return 'wrong_passkey';
        const stored = factor.passkey.signCount;
        const received = verified.signCount;
        if ((stored > 0 || received > 0) && received <= stored) {
          await repo.passkeyAnomaly({
            caller,
            adminId: admin.id,
            factorId: factor.id,
            stored,
            received,
          });
          return 'passkey_sign_count';
        }
        return { factorId: factor.id, signCount: received };
      },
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
      });
      await attempt(admin.email, admin, caller, 'invite', null);
      return { ok: true, session };
    });
  };

  return { password, totp, recoveryCode, passkeyOptions, passkey, acceptInvite };
};

export type SignIn = ReturnType<typeof createSignIn>;
