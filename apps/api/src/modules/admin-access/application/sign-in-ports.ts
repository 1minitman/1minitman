// Ports of the sign-in use case (MOD-01-API-04b). Infrastructure implements them; the use case
// knows no framework, database or Redis.

export interface SignInAdmin {
  id: string;
  email: string;
  status: string;
  passwordHash: string | null;
}

export interface SignInFactor {
  id: string;
  kind: 'totp' | 'webauthn';
  label: string;
  totpSecretEnc: Uint8Array | null;
}

export interface LoginAttempt {
  emailHash: Uint8Array;
  adminId: string | null;
  ip: string | null;
  userAgent: string | null;
  step: 'password' | 'mfa';
  success: boolean;
  failureReason: string | null;
}

/** Who is calling, for attempt rows and audit rows. */
export interface Caller {
  ip: string | null;
  userAgent: string | null;
  requestId?: string;
}

export interface SignInRepository {
  findByEmail(email: string): Promise<SignInAdmin | null>;
  findById(adminId: string): Promise<SignInAdmin | null>;
  /** Confirmed, not revoked; most recently used first (the default factor, [ADM A02]). */
  confirmedFactors(adminId: string): Promise<SignInFactor[]>;
  recordAttempt(attempt: LoginAttempt): Promise<void>;
  /** `admin_consume_recovery_code()`: true once per live code. */
  consumeRecoveryCode(adminId: string, digest: Uint8Array, ip: string | null): Promise<boolean>;
  setPasswordHash(adminId: string, hash: string): Promise<void>;
  /** `admin.session_idle_minutes`, or null when missing or not a positive whole number. */
  idleMinutes(): Promise<number | null>;
  /** Marks the factor used and the sign-in time, with the audit row, in one transaction. */
  completeSignIn(input: {
    caller: Caller;
    adminId: string;
    sessionId: string;
    factorId: string | null;
    action: 'admin.session.create' | 'admin.recovery_code.use';
    at: Date;
  }): Promise<void>;
  /** `admin.lockout.start`, written when a failure starts a lockout. */
  lockoutStarted(input: { caller: Caller; adminId: string; until: Date }): Promise<void>;
  /** Revokes the session with `revoke_reason = 'sign_out'`, with its audit row. */
  signOut(input: { caller: Caller; adminId: string; sessionId: string; at: Date }): Promise<void>;
}

export interface PendingSignIn {
  adminId: string;
}

export interface SignInState {
  begin(pending: PendingSignIn): Promise<string>;
  read(token: string): Promise<PendingSignIn | null>;
  end(token: string): Promise<void>;
  /** True the first time a factor's step is claimed, false after (rule 12). */
  claimTotpStep(factorId: string, step: number): Promise<boolean>;
}

/** `admin.login` for one account and address (rule 10); counts failures only. */
export interface LoginLimiter {
  /** Seconds left on a running lockout, 0 when none. Counts nothing. */
  lockedFor(email: string): Promise<number>;
  /** Counts one failure. */
  fail(
    email: string,
  ): Promise<
    | { outcome: 'allowed'; remaining: number }
    | { outcome: 'locked' | 'limited'; retryAfterSeconds: number }
    | { outcome: 'unavailable' }
  >;
}

export interface IssuedAdminSession {
  sessionId: string;
  token: string;
  expiresAt: Date;
}
