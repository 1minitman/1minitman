import type { ClientKind } from '../../../platform/auth';
import {
  allowIdle,
  forgetEndedSessionsPushTokens,
  withMemberTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import { denyListIdleMs } from '../../../platform/redis-timeouts';
import { createHash } from 'node:crypto';
import type { MemberPrincipal, ReauthMethod } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import { errorLabel, type Logger } from '../../../platform/logger';
import {
  dummyPasswordHash,
  hashBusyProblem,
  passwordHashingFull,
  verifyPassword,
} from '../../../platform/passwords';
import { fingerprintHash, type DeviceDetails, type IntegrityVerdict } from '../domain/device';
import type { SessionRevokeReason } from '@1minitman/db/schema';
import type { CodeEmailSender, IntegrityVerifier } from './credential-ports';
import { accountSubject, type LockoutService } from './lockout-service';
import type { OtpService } from './otp-service';
import {
  confirmPendingSignIn,
  signInMember,
  type CodeChannel,
  type PendingSignIns,
  type SessionStarter,
  type SignInMember,
  type SignInOutcome,
  type SignInStore,
} from './sign-in';
import { refuseBannedDevice, type DeviceBans } from './device-bans';

/*
 * Member sign-in, MOD-03-API-04: L1 password login, L2 / L3 new-device code, PM6 "Was this
 * you?", and re-authentication (rules 4, 8, 10, 11, 12, 25, 26; GAP-MOD03-41 to -46, -48).
 *
 * L1 answers the same for an unknown address, a provider-only member, a wrong password and a
 * password that "It wasn't me" retired (`must_change`, GAP-MOD03-48): 401 `invalid_credentials`,
 * after an Argon2id check of comparable cost (rule 4), each counted by the `login.account` lockout
 * (rule 8). Every outcome writes a `login_attempts` row.
 */

/** A member found by e-mail for a password sign-in. */
export interface PasswordAccount extends SignInMember {
  email: string;
  locale: 'en' | 'pcm' | 'fr';
  /** Null for a provider-only member (rule 1). */
  passwordHash: string | null;
  /** Set by "It wasn't me": the password no longer signs in (GAP-MOD03-48). */
  mustChange: boolean;
}

/** The PM6 answer (`POST /v1/me/security/sign-ins/{id}/answer`). */
export type AnswerOutcome = 'answered' | 'not_found' | 'already_answered';

/** The rows member sign-in reads and writes; PostgreSQL in `infrastructure/sign-in-store.ts`. */
export interface SignInRepository extends SignInStore {
  /** The member behind an address, for L1; deleted accounts are not found (rule 2). */
  accountByEmail(email: string): Promise<PasswordAccount | null>;
  /** A signed-in member, for L2, L3 and re-auth; null once deleted. */
  accountById(tx: Tx, memberId: string): Promise<PasswordAccount | null>;
  /** The member's verified number, for a phone channel; null when there is none. */
  verifiedPhone(tx: Tx, memberId: string): Promise<string | null>;
  /** Records the PM6 answer once; `not_me` also revokes the device and forces a reset. */
  answer(
    tx: Tx,
    input: {
      memberId: string;
      challengeId: string;
      answer: 'was_me' | 'not_me';
      ip: string | null;
    },
  ): Promise<AnswerOutcome>;
}

/** The token service as sign-in uses it (MOD-03-API-02). */
export interface SignInSessions extends SessionStarter {
  revoke(tx: Tx, input: { memberId: string; reason: SessionRevokeReason }): Promise<string[]>;
  deny(sessionIds: string[]): Promise<void>;
  openReauthWindow(sessionId: string, method?: ReauthMethod): Promise<void>;
}

/** Sends a code to a phone by SMS, WhatsApp or voice. Unwired until MOD-11's template: 503. */
export interface CodePhoneSender {
  send(input: {
    to: string;
    channel: Exclude<CodeChannel, 'email'>;
    code: string;
    /** `phone_sign_in`: P1's code (API-07); `phone_verify`: the Black Badge phone step (MOD-06-API-03). */
    purpose: 'new_device' | 'phone_sign_in' | 'phone_verify';
    locale: 'en' | 'pcm' | 'fr';
    expiresAt: Date;
  }): Promise<void>;
}

export interface MemberSignInDeps {
  /** A17 device bans (P-0864): a banned device is refused first, as `device_unavailable`. */
  deviceBans: DeviceBans;
  database: Database;
  repository: SignInRepository;
  pending: PendingSignIns;
  sessions: SignInSessions;
  otp: OtpService;
  lockout: LockoutService;
  integrity: (input: Parameters<IntegrityVerifier['verify']>[0]) => Promise<IntegrityVerdict>;
  /** Absent until MOD-11 seeds the code templates (GAP-MOD03-24, -46): code steps answer 503. */
  senders: { email?: CodeEmailSender; phone?: CodePhoneSender };
  logger: Logger;
  /** Argon2id by default; injectable so rule 4's equal work can be observed in tests. */
  passwords?: PasswordCheck;
}

/** Checks a password against a stored hash, and gives the hash to check when there is none. */
export interface PasswordCheck {
  verify(password: string, hash: string): Promise<boolean>;
  dummyHash(): Promise<string>;
  /** P-1171: true when a check would be refused at once (the limiter's queue is full). */
  full?(): boolean;
}

const argon2PasswordCheck: PasswordCheck = {
  verify: verifyPassword,
  dummyHash: dummyPasswordHash,
  full: () => passwordHashingFull('member'),
};

export interface LoginInput {
  email: string;
  password: string;
  deviceId: string;
  integrityToken: string | null;
  platform: 'ios' | 'android' | 'web';
  appVersion: string | null;
  ip: string | null;
  /** `web` in web mode (`X-Client-Mode: web`), else `app`; fixed on the session (P-0517). */
  clientKind: ClientKind;
  /** Display only, cleaned (TRX-182). */
  details?: DeviceDetails;
}

export interface CodeSent {
  destinationHint: string;
  resendAt: Date;
  expiresAt: Date;
}

/** Rule 2: addresses are trimmed and lower-cased. */
const normaliseEmail = (email: string) => email.trim().toLowerCase();

/** The device id is validated by the contract; a bad one here is a 422, never a guess. */
const deviceHash = (deviceId: string) => {
  const hash = fingerprintHash(deviceId);
  if (!hash) {
    throw new ProblemError('validation', {
      errors: [{ path: 'device_id', code: 'invalid_format', message: 'Expected an install id' }],
    });
  }
  return hash;
};

const unauthenticated = () => new ProblemError('unauthenticated');

export const createMemberSignIn = (deps: MemberSignInDeps) => {
  const { repository } = deps;
  const passwords = deps.passwords ?? argon2PasswordCheck;
  const signInDeps = { store: repository, pending: deps.pending, sessions: deps.sessions };

  /** A refusal before anything else is written: one `login_attempts` row on its own. */
  const refused = (
    attempt: { memberId: string | null; identifierHash: string; fingerprint: string },
    failure: 'invalid_credentials' | 'locked' | 'integrity_failed',
    ip: string | null,
  ) =>
    repository.recordAttempt(null, {
      memberId: attempt.memberId,
      identifierHash: attempt.identifierHash,
      method: 'password',
      success: false,
      failure,
      fingerprintHash: attempt.fingerprint,
      ip,
    });

  /** Rule 8 counts a wrong password; the try that starts the pause answers 423. */
  const wrongPassword = async (email: string, memberId: string | null, ip?: string | null) => {
    const until = await deps.lockout.recordWrongPassword(email, memberId, ip);
    return until
      ? new ProblemError('locked', { until: until.toISOString() })
      : new ProblemError('invalid_credentials');
  };

  const passwordMatches = async (
    password: string,
    account: { passwordHash: string | null; mustChange: boolean } | null,
  ) => {
    // The same Argon2id work whether or not there is a hash to check (rule 4).
    const matches = await passwords.verify(
      password,
      account?.passwordHash ?? (await passwords.dummyHash()),
    );
    return matches && account?.passwordHash != null && !account.mustChange;
  };

  /** `POST /v1/auth/password/login` (L1). */
  const login = async (input: LoginInput): Promise<SignInOutcome> => {
    // P-1171 (TRX-945): a full limiter refuses before anything else, the address not yet read, so
    // the answer is the same for every input and a burst of retries costs no database work. A
    // refusal is not an attempt: nothing is recorded or counted toward lockout.
    if (passwords.full?.()) throw hashBusyProblem();
    const email = normaliseEmail(input.email);
    const fingerprint = deviceHash(input.deviceId);
    await refuseBannedDevice(deps.deviceBans, fingerprint);
    const identifierHash = accountSubject(email);
    const account = await repository.accountByEmail(email);
    const who = { memberId: account?.id ?? null, identifierHash, fingerprint };

    let integrity: IntegrityVerdict;
    try {
      // The interim nonce of GAP-MOD03-51 (TRX-140), until the vendor adapters (GAP-MOD03-18).
      integrity = await deps.integrity({
        platform: input.platform,
        token: input.integrityToken,
        nonce: createHash('sha256').update(`${input.deviceId}|${email}`).digest('hex'),
      });
    } catch (error) {
      if (error instanceof ProblemError && error.code === 'integrity_failed') {
        await refused(who, 'integrity_failed', input.ip);
      }
      throw error;
    }

    try {
      await deps.lockout.assertNotLocked(email, input.ip);
    } catch (error) {
      if (error instanceof ProblemError && error.code === 'locked') {
        await refused(who, 'locked', input.ip);
      }
      throw error;
    }

    // The check runs before `account` is tested, so an unknown address costs the same (rule 4).
    const matches = await passwordMatches(input.password, account);
    if (!account || !matches) {
      const refusal = await wrongPassword(email, account?.id ?? null, input.ip);
      await refused(who, refusal.code === 'locked' ? 'locked' : 'invalid_credentials', input.ip);
      throw refusal;
    }

    const outcome = await withMemberTx(deps.database, account.id, (tx) =>
      signInMember(signInDeps, tx, {
        member: account,
        method: 'password',
        identifierHash,
        device: {
          fingerprintHash: fingerprint,
          platform: input.platform,
          integrity,
          appVersion: input.appVersion,
          ip: input.ip,
          clientKind: input.clientKind,
          model: input.details?.model ?? null,
          osVersion: input.details?.osVersion ?? null,
          city: input.details?.city ?? null,
        },
      }),
    );
    await outcome.afterCommit();
    return outcome;
  };

  /** The live pending sign-in, or 401: the pending token is this step's credential. */
  const pendingOf = async (token: string) => {
    const pending = await deps.pending.read(token);
    if (!pending) throw unauthenticated();
    return pending;
  };

  /** Where a code for this channel goes: the account's address or its verified number. */
  const destinationOf = async (memberId: string, channel: CodeChannel) =>
    withMemberTx(deps.database, memberId, async (tx) => {
      const account = await repository.accountById(tx, memberId);
      if (!account) throw unauthenticated();
      const open = await repository.channels(tx, memberId);
      if (!open.includes(channel)) throw new ProblemError('channel_unavailable');
      const to = channel === 'email' ? account.email : await repository.verifiedPhone(tx, memberId);
      if (!to) throw new ProblemError('channel_unavailable');
      return { to, locale: account.locale };
    });

  /** `POST /v1/auth/device/start` (L2): sends the new-device code by the chosen channel. */
  const deviceStart = async (input: {
    pendingToken: string;
    channel: CodeChannel;
    ip: string | null;
  }): Promise<CodeSent> => {
    const pending = await pendingOf(input.pendingToken);
    const { to, locale } = await destinationOf(pending.memberId, input.channel);
    const email = input.channel === 'email' ? deps.senders.email : undefined;
    const phone = input.channel === 'email' ? undefined : deps.senders.phone;
    if (!email && !phone) throw new ProblemError('dependency_unavailable');
    const issued = await deps.otp.issue({
      purpose: 'new_device',
      channel: input.channel,
      destination: to,
      userId: pending.memberId,
      deviceId: pending.deviceId,
      ip: input.ip,
    });
    await deps.pending.update(input.pendingToken, {
      ...pending,
      otp: { channel: input.channel, challengeId: issued.challengeId },
    });
    const message = {
      to,
      code: issued.code,
      locale,
      expiresAt: issued.expiresAt,
      purpose: 'new_device' as const,
    };
    if (email) {
      await email.send({ ...message, challengeId: issued.challengeId, memberId: pending.memberId });
    } else if (phone && input.channel !== 'email') {
      await phone.send({ ...message, channel: input.channel });
    }
    return {
      destinationHint: issued.hint,
      resendAt: issued.resendAt,
      expiresAt: issued.expiresAt,
    };
  };

  /** `POST /v1/auth/device/verify` (L3): the code proves the device; the session opens. */
  const deviceVerify = async (input: { pendingToken: string; code: string }) => {
    const pending = await pendingOf(input.pendingToken);
    if (!pending.otp) throw new ProblemError('code_expired');
    const { to } = await destinationOf(pending.memberId, pending.otp.channel);
    const challenge = await deps.otp.verify({
      purpose: 'new_device',
      channel: pending.otp.channel,
      destination: to,
      code: input.code,
    });
    // The code spent must be the one this pending sign-in asked for, and the token is spent once.
    if (challenge.id !== pending.otp.challengeId || challenge.userId !== pending.memberId) {
      throw new ProblemError('code_expired');
    }
    if (!(await deps.pending.take(input.pendingToken))) throw new ProblemError('code_expired');
    return withMemberTx(deps.database, pending.memberId, async (tx) => {
      const member = await repository.accountById(tx, pending.memberId);
      if (!member) throw unauthenticated();
      return confirmPendingSignIn(signInDeps, tx, {
        pending,
        member,
        otpChallengeId: challenge.id,
      });
    });
  };

  /** `POST /v1/auth/reauth/start` (GAP-MOD03-44): a re-auth code by e-mail. */
  const reauthStart = async (principal: MemberPrincipal, ip: string | null): Promise<CodeSent> => {
    const sender = deps.senders.email;
    if (!sender) throw new ProblemError('dependency_unavailable');
    const account = await withMemberTx(deps.database, principal.memberId, (tx) =>
      repository.accountById(tx, principal.memberId),
    );
    if (!account) throw unauthenticated();
    const issued = await deps.otp.issue({
      purpose: 'reauth',
      channel: 'email',
      destination: account.email,
      userId: account.id,
      ip,
    });
    await sender.send({
      to: account.email,
      code: issued.code,
      purpose: 'reauth',
      locale: account.locale,
      expiresAt: issued.expiresAt,
      challengeId: issued.challengeId,
      memberId: account.id,
    });
    return {
      destinationHint: issued.hint,
      resendAt: issued.resendAt,
      expiresAt: issued.expiresAt,
    };
  };

  /** Rule 25's password check: a locked account is refused, a wrong password counts (L1). */
  const accountPassword = async (
    account: { id: string; email: string; passwordHash: string | null; mustChange: boolean },
    password: string,
  ) => {
    await deps.lockout.assertNotLocked(account.email);
    if (!(await passwordMatches(password, account))) {
      throw await wrongPassword(account.email, account.id);
    }
  };

  /**
   * The signed-in member's current password, checked as at re-auth (`PUT /v1/me/password`,
   * GAP-MOD03-76). A password that must be reset (PM6) changes only through reset (R1): 409
   * `password_reset_required` before the password is read, so it never counts toward L1.
   */
  const checkPassword = async (memberId: string, password: string): Promise<void> => {
    const account = await withMemberTx(deps.database, memberId, (tx) =>
      repository.accountById(tx, memberId),
    );
    if (!account) throw unauthenticated();
    if (account.mustChange) throw new ProblemError('password_reset_required');
    await accountPassword(account, password);
  };

  /**
   * `POST /v1/auth/reauth` (rule 25): the password, or the e-mail code, opens the 5-minute
   * window of this session. A wrong password counts toward the lockout like L1.
   */
  const reauth = async (
    principal: MemberPrincipal,
    proof: { password: string } | { code: string },
  ): Promise<void> => {
    const account = await withMemberTx(deps.database, principal.memberId, (tx) =>
      repository.accountById(tx, principal.memberId),
    );
    if (!account) throw unauthenticated();
    if ('password' in proof) {
      await accountPassword(account, proof.password);
    } else {
      const challenge = await deps.otp.verify({
        purpose: 'reauth',
        channel: 'email',
        destination: account.email,
        code: proof.code,
      });
      if (challenge.userId !== account.id) throw new ProblemError('code_expired');
    }
    try {
      // The method is the window's value: deletion records it (MOD-16-API-04, plan rule 13).
      await deps.sessions.openReauthWindow(
        principal.sessionId,
        'password' in proof ? 'password' : 'email_code',
      );
    } catch (error) {
      deps.logger.error('re-auth window not written', {
        error: errorLabel(error),
      });
      throw new ProblemError('dependency_unavailable');
    }
  };

  /**
   * `POST /v1/me/security/sign-ins/{id}/answer` (PM6, rule 12). `not_me` ends every session of
   * the member, this one too, and puts them on the deny list before the answer is committed: if
   * Redis fails nothing is recorded and the member can answer again (503).
   */
  const answer = async (
    principal: MemberPrincipal,
    input: { signInId: string; answer: 'was_me' | 'not_me'; ip: string | null },
  ): Promise<void> => {
    await withMemberTx(deps.database, principal.memberId, async (tx) => {
      const outcome = await repository.answer(tx, {
        memberId: principal.memberId,
        challengeId: input.signInId,
        answer: input.answer,
        ip: input.ip,
      });
      if (outcome === 'not_found') throw new ProblemError('not_found');
      if (outcome === 'already_answered') throw new ProblemError('already_answered');
      if (input.answer !== 'not_me') return;
      const ended = await deps.sessions.revoke(tx, {
        memberId: principal.memberId,
        reason: 'not_me',
      });
      // The member says a device is not theirs: the ended devices' push tokens go (GAP-MOD03-87).
      await forgetEndedSessionsPushTokens(tx, principal.memberId, ended);
      // P-1390: the deny list writes one Redis command per session inside this transaction; P-1395
      // writes it after the commit.
      await allowIdle(tx, denyListIdleMs(ended.length), 'session deny list');
      try {
        await deps.sessions.deny(ended);
      } catch (error) {
        deps.logger.error('session deny list not written for not_me', {
          error: errorLabel(error),
        });
        throw new ProblemError('dependency_unavailable');
      }
    });
  };

  return { login, deviceStart, deviceVerify, reauthStart, reauth, checkPassword, answer };
};

export type MemberSignIn = ReturnType<typeof createMemberSignIn>;
