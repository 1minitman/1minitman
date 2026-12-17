// Ports of the sign-in use case (MOD-01-API-04b). Infrastructure implements them; the use case
// knows no framework, database or Redis.

export interface SignInAdmin {
  id: string;
  email: string;
  status: string;
  passwordHash: string | null;
  /** `admin_users.password_set_at`: when the password was last set; null when never. */
  passwordSetAt: Date | null;
  /**
   * `admin_users.locked_until`: a lock by "This wasn't me" or an admin (rule 23); sign-in is
   * refused with `locked` until then, as every request already is.
   */
  lockedUntil: Date | null;
  /**
   * `admin_users.is_break_glass`: the dormant account, which enrols no TOTP: only its hardware
   * passkey and its sealed recovery codes (point 14, TRX-123). Absent is false.
   */
  isBreakGlass?: boolean;
}

export interface SignInFactor {
  id: string;
  kind: 'totp' | 'webauthn';
  label: string;
  totpSecretEnc: Uint8Array | null;
  passkey: PasskeyCredential | null;
}

/** A stored passkey (`admin_mfa_factors.webauthn_*`). */
export interface PasskeyCredential {
  id: Uint8Array;
  publicKey: Uint8Array;
  signCount: number;
  transports: string[];
}

/**
 * The WebAuthn ceremonies (MOD-01-API-04c, rule 13). Infrastructure binds the relying party (the
 * console's origin and host) and always requires user verification. Requests and responses are
 * the browser library's JSON, opaque here. A check that fails for any reason answers null.
 */
export interface PasskeyVerifier {
  authenticationOptions(
    allow: PasskeyCredential[],
  ): Promise<{ options: object; challenge: string }>;
  /** The credential id a response names, or null when it cannot be read. */
  credentialIdOf(response: unknown): Uint8Array | null;
  /**
   * The signature counter the authenticator reports; the caller compares it with the stored one,
   * so the regression is seen and alerted (rule 13) rather than thrown away.
   */
  verifyAuthentication(input: {
    response: unknown;
    challenge: string;
    credential: PasskeyCredential;
  }): Promise<{ signCount: number } | null>;
  registrationOptions(input: {
    adminId: string;
    email: string;
    exclude: PasskeyCredential[];
  }): Promise<{ options: object; challenge: string }>;
  verifyRegistration(input: {
    response: unknown;
    challenge: string;
  }): Promise<(PasskeyCredential & { aaguid: string | null }) | null>;
}

export interface LoginAttempt {
  emailHash: Uint8Array;
  adminId: string | null;
  ip: string | null;
  userAgent: string | null;
  step: 'password' | 'mfa' | 'invite';
  success: boolean;
  failureReason: string | null;
  /** ISO 3166 alpha-2 from the admin edge (`X-Admin-Edge-Country`), or null (TRX-121, TRX-185). */
  ipCountry: string | null;
}

/** Who is calling, for attempt rows and audit rows. */
export interface Caller {
  ip: string | null;
  userAgent: string | null;
  requestId?: string;
  /**
   * The country the admin edge Worker reports for the address (`X-Admin-Edge-Country`, from
   * `request.cf.country`; DEC-009 as amended by TRX-185), upper-case alpha-2;
   * absent when unknown (`XX`, `T1` or missing). City and network are not sent yet
   * (GAP-MOD01-32).
   */
  country?: string;
}

export interface SignInRepository {
  findByEmail(email: string): Promise<SignInAdmin | null>;
  findById(adminId: string): Promise<SignInAdmin | null>;
  /** Confirmed, not revoked; most recently used first (the default factor, [ADM A02]). */
  confirmedFactors(adminId: string): Promise<SignInFactor[]>;
  /** Unused, unrevoked recovery codes of the admin (MOD-01-API-05). */
  recoveryCodesLeft(adminId: string): Promise<number>;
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
    /** A passkey's new signature counter, stored with the sign-in. */
    signCount?: number;
  }): Promise<void>;
  /**
   * Ends a session that a second-factor step issued while a revoke-all was ending the admin's
   * pending sign-ins (GAP-MOD01-24): `revoke_reason = 'admin'`, with the audit row.
   */
  endVoidedSession(input: {
    caller: Caller;
    adminId: string;
    sessionId: string;
    at: Date;
  }): Promise<void>;
  /**
   * Rule 16: spends a live invite (status `invited`, not expired) whose token hashes to
   * `tokenHash`, with its `admin.invite.accept` audit row; the admin, or null.
   */
  acceptInvite(input: {
    caller: Caller;
    tokenHash: Uint8Array;
    at: Date;
  }): Promise<SignInAdmin | null>;
  /** A `passkey_anomaly` alert: the counter did not go up (rule 13). */
  passkeyAnomaly(input: {
    caller: Caller;
    adminId: string;
    factorId: string;
    stored: number;
    received: number;
  }): Promise<void>;
  /** `admin.lockout.start`, written when a failure starts a lockout. */
  lockoutStarted(input: { caller: Caller; adminId: string; until: Date }): Promise<void>;
  /**
   * `admin_users.password_set_at` as committed, in ms (null when empty or no such admin). The
   * read takes a share lock on the row, so it waits for a password change that is being written
   * and then sees it: with the read made after the session exists, either this sees the new
   * time, or the change runs afterwards and ends the session with the others (review of #123).
   */
  settledPasswordSetAt(adminId: string): Promise<number | null>;
  /** Revokes the session with `revoke_reason = 'sign_out'`, with its audit row. */
  signOut(input: { caller: Caller; adminId: string; sessionId: string; at: Date }): Promise<void>;
}

export interface PendingSignIn {
  adminId: string;
  /**
   * `admin_users.password_set_at` of the row the password was checked against, in ms since the
   * epoch (null when the column is empty). A factor step refuses when the row no longer says
   * the same: the password this sign-in proved has been replaced (review of #123). A time, not
   * anything derived from the password.
   */
  passwordSetAt: number | null;
}

export interface SignInState {
  /** Starts a pending sign-in; the store records when it began. */
  begin(pending: PendingSignIn): Promise<string>;
  /**
   * The pending sign-in of a token; null when there is none, it has expired, or it began at or
   * before the admin's pending sign-ins were last ended (`voidPending`), in which case it is
   * deleted too.
   */
  read(token: string): Promise<PendingSignIn | null>;
  end(token: string): Promise<void>;
  /**
   * Ends every pending sign-in of an admin that has begun so far: one that passed the password
   * step can no longer finish with a second factor (GAP-MOD01-24). Called by revoke-all; "This
   * wasn't me" (`MOD-01-API-09`) calls it too when it is built. A sign-in begun afterwards is
   * not affected. A password change needs no mark: it moves `password_set_at`, which a
   * pending sign-in carries and the factor step compares.
   */
  voidPending(adminId: string): Promise<void>;
  /** True the first time a factor's step is claimed, false after (rule 12). */
  claimTotpStep(factorId: string, step: number): Promise<boolean>;
  /**
   * One sign-in check at a time per account and address: true when the turn was taken, false
   * while another request holds it. Concurrent guesses cannot then all pass the lockout check
   * before any of them is counted (review of #64).
   */
  takeTurn(subject: string): Promise<string | null>;
  /** Ends the turn only if `token` still holds it (a turn that outlived its TTL is not ours). */
  endTurn(subject: string, token: string): Promise<void>;
  /**
   * A WebAuthn challenge, kept for one ceremony (MOD-01-API-04c): `put` replaces any earlier one
   * under the same key, `take` reads it once.
   */
  putChallenge(key: string, challenge: string): Promise<void>;
  takeChallenge(key: string): Promise<string | null>;
}

/** `admin.login` for one account and address (rule 10); counts failures only. */
export interface LoginLimiter {
  /** The hashed account-and-address subject, for `takeTurn`. */
  subject(email: string): string;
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

/**
 * The sign-in alerts of [ADM A03] (MOD-01-API-09 (a)): told of every counted failure and every
 * new session. Never throws and never refuses: an alert is a notice, not a gate.
 */
export interface SignInAlerts {
  afterFailure(input: { caller: Caller; adminId: string | null }): Promise<void>;
  afterSignIn(input: {
    caller: Caller;
    adminId: string;
    sessionId: string;
    at: Date;
  }): Promise<void>;
}
