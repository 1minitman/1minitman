import type { Tx } from '@1minitman/db';
import type { SessionAuthMethod } from '@1minitman/db/schema';
import type { ClientKind } from '../../../platform/auth';
import type { IntegrityVerdict } from '../domain/device';
import type { OtpChannel } from '../domain/otp';

/*
 * "Sign in on this device" (MOD-03-API-04; rules 10, 11, 26; [TR §13.2]). Every sign-in method
 * ends here once the member is known: password (this task), Google and Apple (MOD-03-API-06a) and
 * phone (MOD-03-API-07). It runs inside the caller's member transaction, so a caller can link an
 * identity in the same transaction; what needs Redis comes back as `afterCommit`, which the caller
 * runs after the commit.
 *
 * A trusted device gets a session at once. An unseen one (no row, never confirmed, or revoked
 * after "It wasn't me") gets a `new_device_challenges` row and a pending sign-in token
 * (GAP-MOD03-41): the member proves the device with a code (L2 / L3), then `confirmDevice` trusts
 * it, opens the session and queues the N18 alert (rule 11). A phone code is itself that proof
 * (GAP-MOD03-38): `deviceProven` confirms the device in the same step.
 */

/** The pair the token service issues (MOD-03-API-02). */
export interface TokenPair {
  sessionId: string;
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

/** `login_attempts.method` and, for a session, `sessions.auth_method`. */
export type SignInMethod = 'password' | 'google' | 'apple' | 'phone_otp';

/** `login_attempts.failure_reason` [SQL]. */
export type SignInFailure =
  | 'invalid_credentials'
  | 'locked'
  | 'not_linked'
  | 'provider_error'
  | 'integrity_failed'
  | 'suspended'
  | 'rate_limited';

/** `account_status_t` [SQL]. */
export type AccountStatus =
  'onboarding' | 'active' | 'restricted' | 'suspended' | 'banned' | 'deletion_pending' | 'deleted';

/** The member being signed in, as the caller read them. */
export interface SignInMember {
  id: string;
  status: AccountStatus;
  onboardingStep: number | null;
}

/** The device as the request describes it. The install id is kept only as its SHA-256. */
export interface SignInDevice {
  fingerprintHash: string;
  platform: 'ios' | 'android' | 'web';
  integrity: IntegrityVerdict;
  appVersion?: string | null;
  osVersion?: string | null;
  model?: string | null;
  ip: string | null;
  city?: string | null;
  /** The request's client: `web` in web mode (`X-Client-Mode: web`), else `app` (P-0517). */
  clientKind: ClientKind;
}

export interface SignInInput {
  member: SignInMember;
  method: SignInMethod;
  /** `login_attempts.identifier_hash`: SHA-256 of the address, provider `sub` or number. */
  identifierHash: string;
  device: SignInDevice;
  /** The phone code already proved the device (API-07, GAP-MOD03-38): that challenge's id. */
  deviceProven?: { otpChallengeId: string };
}

export type CodeChannel = OtpChannel;

/** What a pending sign-in remembers between L1 and L3 (GAP-MOD03-41). */
export interface PendingSignIn {
  memberId: string;
  deviceId: string;
  /** `new_device_challenges.id`. */
  challengeId: string;
  method: SignInMethod;
  identifierHash: string;
  fingerprintHash: string;
  ip: string | null;
  city: string | null;
  /** The L1 request's client (P-0517); absent on a pending sign-in stored before it, read as app. */
  clientKind?: ClientKind;
  /** The code sent by `device/start`, once one is. */
  otp?: { channel: CodeChannel; challengeId: string };
}

/** The confirmed device as L4 shows it (TRX-197): its model and last city, null when unknown. */
export interface ConfirmedDevice {
  name: string | null;
  city: string | null;
}

export type SignInOutcome =
  | {
      kind: 'signed_in';
      tokens: TokenPair;
      accountStatus: AccountStatus;
      onboardingStep: number | null;
      deviceId: string;
      newDevice: boolean;
      afterCommit: () => Promise<void>;
    }
  | {
      kind: 'device_confirmation_required';
      pendingToken: string;
      expiresAt: Date;
      channels: CodeChannel[];
      afterCommit: () => Promise<void>;
    };

/** The rows sign-in writes; PostgreSQL in `infrastructure/sign-in-store.ts`. */
export interface SignInStore {
  /** Upserts `devices` on (user, fingerprint) and returns whether it is trusted now. */
  upsertDevice(
    tx: Tx,
    memberId: string,
    device: SignInDevice,
  ): Promise<{ id: string; trusted: boolean }>;
  /** One `login_attempts` row. Outside a transaction for a refusal (nothing else is written). */
  recordAttempt(
    tx: Tx | null,
    attempt: {
      memberId: string | null;
      identifierHash: string;
      method: SignInMethod;
      success: boolean;
      failure: SignInFailure | null;
      fingerprintHash: string | null;
      ip: string | null;
    },
  ): Promise<void>;
  /** A `new_device_challenges` row, `answer = pending`. */
  openDeviceChallenge(tx: Tx, memberId: string, deviceId: string): Promise<string>;
  /**
   * Proves the device: `devices.trusted_at` (and clears `revoked_at`), the challenge confirmed
   * with its code, and N18 queued with `alert_email_sent_at` (rule 11, plan §4.2).
   */
  confirmDevice(
    tx: Tx,
    input: { memberId: string; deviceId: string; challengeId: string; otpChallengeId: string },
  ): Promise<ConfirmedDevice>;
  /** The code channels open to this member: e-mail, and phone channels with a verified number. */
  channels(tx: Tx, memberId: string): Promise<CodeChannel[]>;
}

export interface PendingSignIns {
  /**
   * A new single-use token (only its SHA-256 is kept), alive for `otp.ttl_minutes`, read on the
   * sign-in's own transaction (P-1411, TRX-1186): never a second connection while it holds one.
   */
  create(tx: Tx, pending: PendingSignIn): Promise<{ token: string; expiresAt: Date }>;
  /** Reads a live pending sign-in; null when unknown, used or expired. */
  read(token: string): Promise<PendingSignIn | null>;
  /** Records the code sent for it; keeps the expiry. */
  update(token: string, pending: PendingSignIn): Promise<void>;
  /** Spends it; false when it was already spent (two verifies racing: only one wins). */
  take(token: string): Promise<boolean>;
}

export interface SessionStarter {
  startSession(
    tx: Tx,
    input: {
      memberId: string;
      authMethod: SessionAuthMethod;
      deviceId: string;
      ip: string | null;
      city: string | null;
      clientKind: ClientKind;
    },
  ): Promise<TokenPair>;
}

export interface SignInDeps {
  store: SignInStore;
  pending: PendingSignIns;
  sessions: SessionStarter;
}

const nothing = () => Promise.resolve();

/** Opens the session on a proven device and records the success. */
const openSession = async (
  deps: SignInDeps,
  tx: Tx,
  input: {
    member: SignInMember;
    method: SignInMethod;
    identifierHash: string;
    fingerprintHash: string;
    deviceId: string;
    ip: string | null;
    city: string | null;
    clientKind: ClientKind;
    newDevice: boolean;
  },
): Promise<Extract<SignInOutcome, { kind: 'signed_in' }>> => {
  const tokens = await deps.sessions.startSession(tx, {
    memberId: input.member.id,
    authMethod: input.method,
    deviceId: input.deviceId,
    ip: input.ip,
    city: input.city,
    clientKind: input.clientKind,
  });
  await deps.store.recordAttempt(tx, {
    memberId: input.member.id,
    identifierHash: input.identifierHash,
    method: input.method,
    success: true,
    failure: null,
    fingerprintHash: input.fingerprintHash,
    ip: input.ip,
  });
  // Rule 26 (GAP-MOD03-43): every status signs in and is returned; routes gated on status refuse.
  return {
    kind: 'signed_in',
    tokens,
    accountStatus: input.member.status,
    onboardingStep: input.member.onboardingStep,
    deviceId: input.deviceId,
    newDevice: input.newDevice,
    afterCommit: nothing,
  };
};

/** The shared sign-in step; see the comment at the top. */
export const signInMember = async (
  deps: SignInDeps,
  tx: Tx,
  input: SignInInput,
): Promise<SignInOutcome> => {
  const { member, device } = input;
  const known = await deps.store.upsertDevice(tx, member.id, device);
  const session = {
    member,
    method: input.method,
    identifierHash: input.identifierHash,
    fingerprintHash: device.fingerprintHash,
    deviceId: known.id,
    ip: device.ip,
    city: device.city ?? null,
    clientKind: device.clientKind,
  };
  if (known.trusted) return openSession(deps, tx, { ...session, newDevice: false });

  const challengeId = await deps.store.openDeviceChallenge(tx, member.id, known.id);
  if (input.deviceProven) {
    await deps.store.confirmDevice(tx, {
      memberId: member.id,
      deviceId: known.id,
      challengeId,
      otpChallengeId: input.deviceProven.otpChallengeId,
    });
    return openSession(deps, tx, { ...session, newDevice: true });
  }

  const channels = await deps.store.channels(tx, member.id);
  // The token is written to Redis before the answer and outlives a rolled-back transaction only
  // as a dead end: its challenge row does not exist, so `device/verify` cannot confirm it.
  const created = await deps.pending.create(tx, {
    memberId: member.id,
    deviceId: known.id,
    challengeId,
    method: input.method,
    identifierHash: input.identifierHash,
    fingerprintHash: device.fingerprintHash,
    ip: device.ip,
    city: device.city ?? null,
    clientKind: device.clientKind,
  });
  return {
    kind: 'device_confirmation_required',
    pendingToken: created.token,
    expiresAt: created.expiresAt,
    channels,
    afterCommit: nothing,
  };
};

/**
 * L3: the code proved the device. Confirms it and opens the session, in the member transaction
 * the caller runs; the pending token is already spent.
 */
export const confirmPendingSignIn = async (
  deps: SignInDeps,
  tx: Tx,
  input: { pending: PendingSignIn; member: SignInMember; otpChallengeId: string },
): Promise<Extract<SignInOutcome, { kind: 'signed_in' }> & { device: ConfirmedDevice }> => {
  const { pending } = input;
  const device = await deps.store.confirmDevice(tx, {
    memberId: pending.memberId,
    deviceId: pending.deviceId,
    challengeId: pending.challengeId,
    otpChallengeId: input.otpChallengeId,
  });
  const opened = await openSession(deps, tx, {
    member: input.member,
    method: pending.method,
    identifierHash: pending.identifierHash,
    fingerprintHash: pending.fingerprintHash,
    deviceId: pending.deviceId,
    ip: pending.ip,
    city: pending.city,
    // The kind of the L1 request, kept with the pending sign-in; one stored before P-0517 is app.
    clientKind: pending.clientKind ?? 'app',
    newDevice: true,
  });
  return { ...opened, device };
};
