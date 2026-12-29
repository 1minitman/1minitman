import type { ClientKind } from '../../../platform/auth';
import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { createHash } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { fingerprintHash, type DeviceDetails, type IntegrityVerdict } from '../domain/device';
import { destinationHint } from '../domain/otp';
import {
  ProviderTokenInvalid,
  ProviderUnavailable,
  unverifiedSubject,
  type OAuthProvider,
  type ProviderIdentity,
} from '../domain/provider-token';
import type { LinkTokens, NonceLedger, PendingLink, ProviderTokenVerifier } from './oauth-ports';
import type { CodeEmailSender, IntegrityVerifier, PolicyCounter } from './credential-ports';
import type { AgeGate, RegistrationGate } from './email-signup';
import { SIGNUP_DEVICE_POLICY } from './email-signup';
import type { LockoutService } from './lockout-service';
import { accountSubject } from './lockout-service';
import type { CodeSent, PasswordCheck } from './member-sign-in';
import type { OtpService } from './otp-service';
import type {
  SessionStarter,
  SignInDevice,
  SignInInput,
  SignInMember,
  SignInOutcome,
  SignInStore,
  TokenPair,
} from './sign-in';
import { refuseBannedDevice, type DeviceBans } from './device-bans';

/*
 * Google and Apple sign-in (MOD-03-API-06a; plan §4.1 G1, AP1, S1, S2, OB4; rules 16 and 18;
 * GAP-MOD03-26 to -30, -64 to -66; TRX-157).
 *
 * The id token is verified and its nonce spent first. Then, in this order:
 * - the identity (provider, `sub`) has a member: that member signs in through `signInMember`
 *   (API-04), so an unseen device is challenged as for a password; a sign-up answers
 *   `account_exists` around the same outcome (OB4, rule 18);
 * - the provider's verified, non-relay e-mail belongs to an account without this provider: S2,
 *   `link_required`, for both intents; nothing is linked until the account is proved (rule 16,
 *   GAP-MOD03-65). An account already linked to another identity of this provider cannot take a
 *   second: `not_linked` for a sign-in, 409 `provider_conflict` for a sign-up (GAP-MOD03-66);
 * - otherwise a sign-in is `not_linked` (S1·E) and a sign-up creates the account at step 3
 *   (TRX-131), which needs a verified provider e-mail (GAP-MOD03-66).
 */

/** The account an e-mail or link names, with what S2 needs. */
export interface OAuthAccount extends SignInMember {
  email: string;
  locale: 'en' | 'pcm' | 'fr';
  passwordHash: string | null;
  mustChange: boolean;
  /** A live identity of the provider in question. */
  providerLinked: boolean;
}

export interface NewProviderAccount {
  memberId: string;
  provider: OAuthProvider;
  email: string;
  firstName: string | null;
  lastName: string | null;
  locale: 'en' | 'pcm' | 'fr';
  device: Pick<
    SignInDevice,
    'fingerprintHash' | 'platform' | 'integrity' | 'ip' | 'model' | 'osVersion' | 'city'
  >;
}

export interface LinkIdentityInput {
  memberId: string;
  provider: OAuthProvider;
  sub: string;
  email: string | null;
  emailVerified: boolean;
  isPrivateRelay: boolean;
  nameShared: boolean;
  /** `settings`: added from D17 (MOD-03-API-06b). */
  linkedVia: 'signup' | 'link_password' | 'link_email_code' | 'settings';
}

/** PostgreSQL in `infrastructure/oauth-store.ts`. */
export interface OAuthStore {
  identity(
    provider: OAuthProvider,
    sub: string,
  ): Promise<{ identityId: string; member: SignInMember } | null>;
  accountByEmail(email: string, provider: OAuthProvider): Promise<OAuthAccount | null>;
  accountById(tx: Tx, memberId: string, provider: OAuthProvider): Promise<OAuthAccount | null>;
  newMemberId(): Promise<string>;
  /** Null when another account took the address first. */
  createAccount(tx: Tx, input: NewProviderAccount): Promise<{ deviceId: string } | null>;
  linkIdentity(tx: Tx, input: LinkIdentityInput): Promise<'linked' | 'conflict'>;
  touchIdentity(tx: Tx, identityId: string): Promise<void>;
}

export interface OAuthSignInDeps {
  /** A17 device bans (P-0864): a banned device is refused first, as `device_unavailable`. */
  deviceBans: DeviceBans;
  database: Database;
  store: OAuthStore;
  /** API-04's `recordAttempt`, for the refusals this flow writes. */
  attempts: Pick<SignInStore, 'recordAttempt'>;
  /** API-04's shared step, bound to its store, pending sign-ins and token service. */
  signInMember: (tx: Tx, input: SignInInput) => Promise<SignInOutcome>;
  sessions: SessionStarter;
  verifier: ProviderTokenVerifier;
  nonces: NonceLedger;
  /** GAP-MOD03-28: the audiences each provider's tokens may carry. */
  audiences: Record<OAuthProvider, readonly string[]>;
  links: LinkTokens;
  otp: OtpService;
  lockout: LockoutService;
  passwords: PasswordCheck;
  integrity: (input: Parameters<IntegrityVerifier['verify']>[0]) => Promise<IntegrityVerdict>;
  gate: RegistrationGate;
  ageGate: AgeGate;
  counter: PolicyCounter;
  /** Unwired until MOD-11's code template (GAP-MOD03-31): `link/start` answers 503. */
  sender?: CodeEmailSender;
  logger: Logger;
}

export interface OAuthSignInInput {
  provider: OAuthProvider;
  idToken: string;
  nonce: string;
  intent: 'sign_in' | 'sign_up';
  deviceId: string;
  integrityToken: string | null;
  platform: 'ios' | 'android' | 'web';
  locale: 'en' | 'pcm' | 'fr' | null;
  name: { first?: string; last?: string } | null;
  ip: string | null;
  /** `web` in web mode (`X-Client-Mode: web`), else `app`; fixed on the session (P-0517). */
  clientKind: ClientKind;
  /** Display only, cleaned (TRX-182). */
  details?: DeviceDetails;
}

type Session = Extract<
  SignInOutcome,
  { kind: 'signed_in' } | { kind: 'device_confirmation_required' }
>;

export type OAuthOutcome =
  | Session
  | {
      kind: 'link_required';
      linkToken: string;
      expiresAt: Date;
      emailHint: string;
      proofs: ('password' | 'code')[];
    }
  | { kind: 'not_linked' }
  | { kind: 'account_exists'; session: Session };

/** `login_attempts.identifier_hash` of a provider sign-in: SHA-256 of the provider `sub`. */
export const subjectHash = (sub: string) => createHash('sha256').update(sub).digest('hex');

/**
 * The interim integrity nonce (GAP-MOD03-51, TRX-140) for a provider sign-in: SHA-256 of
 * `{device_id}|{raw provider nonce}`, both of which the app holds before it asks for the token.
 */
export const oauthIntegrityNonce = (deviceId: string, rawNonce: string) =>
  createHash('sha256').update(`${deviceId}|${rawNonce}`).digest('hex');

/** TRX-131: a name part is kept only when it is 1 to 40 characters once trimmed. */
export const namePart = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim() ?? '';
  return trimmed.length >= 1 && trimmed.length <= 40 ? trimmed : null;
};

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

export const createOAuthSignIn = (deps: OAuthSignInDeps) => {
  /** Verifies the token and spends its nonce; refusals and outages become problems. */
  const verified = async (input: OAuthSignInInput, fingerprint: string) => {
    let identity: ProviderIdentity;
    try {
      identity = await deps.verifier.verify({
        provider: input.provider,
        idToken: input.idToken,
        rawNonce: input.nonce,
        audiences: deps.audiences[input.provider],
      });
    } catch (error) {
      if (error instanceof ProviderTokenInvalid) {
        throw new ProblemError('provider_token_invalid');
      }
      if (error instanceof ProviderUnavailable) {
        deps.logger.warn('provider keys unavailable', {
          provider: input.provider,
          reason: error.reason,
        });
        await deps.attempts.recordAttempt(null, {
          memberId: null,
          identifierHash: subjectHash(unverifiedSubject(input.idToken) ?? input.idToken),
          method: input.provider,
          success: false,
          failure: 'provider_error',
          fingerprintHash: fingerprint,
          ip: input.ip,
        });
        throw new ProblemError('provider_error');
      }
      throw error;
    }
    // GAP-MOD03-27: a replayed token is refused like any other bad token.
    if (!(await deps.nonces.spend(input.provider, input.nonce, identity.expiresAt))) {
      throw new ProblemError('provider_token_invalid');
    }
    return identity;
  };

  const refuse = (
    input: OAuthSignInInput,
    identity: ProviderIdentity,
    fingerprint: string,
    failure: 'not_linked' | 'integrity_failed',
  ) =>
    deps.attempts.recordAttempt(null, {
      memberId: null,
      identifierHash: subjectHash(identity.sub),
      method: input.provider,
      success: false,
      failure,
      fingerprintHash: fingerprint,
      ip: input.ip,
    });

  /** The known identity's member signs in (API-04); OB4 wraps it for a sign-up. */
  const signInKnown = async (
    input: OAuthSignInInput,
    identity: ProviderIdentity,
    known: { identityId: string; member: SignInMember },
    device: SignInDevice,
  ): Promise<OAuthOutcome> => {
    const outcome = await withMemberTx(deps.database, known.member.id, async (tx) => {
      await deps.store.touchIdentity(tx, known.identityId);
      return deps.signInMember(tx, {
        member: known.member,
        method: input.provider,
        identifierHash: subjectHash(identity.sub),
        device,
      });
    });
    await outcome.afterCommit();
    return input.intent === 'sign_up' ? { kind: 'account_exists', session: outcome } : outcome;
  };

  /** S2: remember the identity for 10 minutes and say how the account can be proved. */
  const linkRequired = async (
    identity: ProviderIdentity,
    account: OAuthAccount,
    device: SignInDevice,
  ): Promise<OAuthOutcome> => {
    const link: PendingLink = {
      memberId: account.id,
      provider: identity.provider,
      sub: identity.sub,
      email: identity.email,
      emailVerified: identity.emailVerified,
      isPrivateRelay: identity.isPrivateRelay,
      device: {
        fingerprintHash: device.fingerprintHash,
        platform: device.platform,
        integrity: device.integrity,
        ip: device.ip,
        // The kind of the request that asked for the link: the session the link opens has it.
        clientKind: device.clientKind,
        // The linked device gets what the client and the edge sent (TRX-182, P-0316).
        model: device.model ?? null,
        osVersion: device.osVersion ?? null,
        city: device.city ?? null,
      },
    };
    const created = await deps.links.create(link);
    return {
      kind: 'link_required',
      linkToken: created.token,
      expiresAt: created.expiresAt,
      emailHint: destinationHint('email', account.email),
      proofs: account.passwordHash && !account.mustChange ? ['password', 'code'] : ['code'],
    };
  };

  /** A new account at step 3 with its identity, device and session (GAP-MOD03-26, TRX-131). */
  const signUp = async (
    input: OAuthSignInInput,
    identity: ProviderIdentity,
    device: SignInDevice,
  ): Promise<Session | 'taken'> => {
    if (!identity.email || !identity.emailVerified) {
      throw new ProblemError('validation', {
        detail: 'The provider has not verified this e-mail address.',
        errors: [
          {
            path: 'id_token',
            code: 'provider_email_unverified',
            message: 'Provider e-mail not verified',
          },
        ],
      });
    }
    if (!input.locale) {
      throw new ProblemError('validation', {
        errors: [{ path: 'locale', code: 'required', message: 'Required for a sign-up' }],
      });
    }
    if (!(await deps.gate.isOpen(input.platform))) throw new ProblemError('registration_closed');
    const counted = await deps.counter.hit(SIGNUP_DEVICE_POLICY, device.fingerprintHash);
    if (counted.outcome === 'limited' || counted.outcome === 'locked') {
      throw new ProblemError('rate_limited', { retry_after_seconds: counted.retryAfterSeconds });
    }
    if (counted.outcome === 'unavailable' && counted.refuse) {
      throw new ProblemError('dependency_unavailable');
    }
    if (await deps.ageGate.isBlocked(device.fingerprintHash)) {
      throw new ProblemError('age_gate_blocked');
    }

    const firstName = namePart(input.name?.first ?? identity.givenName);
    const lastName = namePart(input.name?.last ?? identity.familyName);
    const memberId = await deps.store.newMemberId();
    const email = identity.email;
    const locale = input.locale;
    const created = await withMemberTx(deps.database, memberId, async (tx) => {
      const account = await deps.store.createAccount(tx, {
        memberId,
        provider: input.provider,
        email,
        firstName,
        lastName,
        locale,
        device,
      });
      if (!account) return null;
      const linked = await deps.store.linkIdentity(tx, {
        memberId,
        provider: input.provider,
        sub: identity.sub,
        email,
        emailVerified: identity.emailVerified,
        isPrivateRelay: identity.isPrivateRelay,
        nameShared: firstName !== null || lastName !== null,
        linkedVia: 'signup',
      });
      // The identity was linked to another account meanwhile: undo the new one.
      if (linked === 'conflict') throw new RaceLost();
      const tokens: TokenPair = await deps.sessions.startSession(tx, {
        memberId,
        authMethod: input.provider,
        deviceId: account.deviceId,
        ip: device.ip,
        city: null,
        clientKind: device.clientKind,
      });
      await deps.attempts.recordAttempt(tx, {
        memberId,
        identifierHash: subjectHash(identity.sub),
        method: input.provider,
        success: true,
        failure: null,
        fingerprintHash: device.fingerprintHash,
        ip: device.ip,
      });
      return { tokens, deviceId: account.deviceId };
    }).catch((error: unknown) => {
      if (error instanceof RaceLost) return null;
      throw error;
    });
    if (!created) return 'taken';
    return {
      kind: 'signed_in',
      tokens: created.tokens,
      accountStatus: 'onboarding',
      onboardingStep: 3,
      deviceId: created.deviceId,
      // The first device of a new account: there was nothing to confirm (as `email/verify`).
      newDevice: false,
      afterCommit: () => Promise.resolve(),
    };
  };

  /** The decision after verification; `retry` once if a racing request took the account. */
  const decide = async (
    input: OAuthSignInInput,
    identity: ProviderIdentity,
    device: SignInDevice,
    retry: boolean,
  ): Promise<OAuthOutcome> => {
    const known = await deps.store.identity(input.provider, identity.sub);
    if (known) return signInKnown(input, identity, known, device);

    // Rule 16: a private-relay address matches by `sub` only.
    const account =
      identity.email && identity.emailVerified && !identity.isPrivateRelay
        ? await deps.store.accountByEmail(identity.email, input.provider)
        : null;
    if (account && !account.providerLinked) return linkRequired(identity, account, device);
    if (account || input.intent === 'sign_in') {
      if (account && input.intent === 'sign_up') throw new ProblemError('provider_conflict');
      await refuse(input, identity, device.fingerprintHash, 'not_linked');
      return { kind: 'not_linked' };
    }

    const signedUp = await signUp(input, identity, device);
    if (signedUp !== 'taken') return signedUp;
    // Another request took the address or the identity first: decide again, once.
    if (!retry) throw new ProblemError('provider_conflict');
    return decide(input, identity, device, false);
  };

  /** `POST /v1/auth/oauth/google` and `/apple`. */
  const signIn = async (input: OAuthSignInInput): Promise<OAuthOutcome> => {
    const fingerprint = deviceHash(input.deviceId);
    // P-0864: first, for both intents; the sign-up step below is only reached through here.
    await refuseBannedDevice(deps.deviceBans, fingerprint);
    const identity = await verified(input, fingerprint);

    let integrity: IntegrityVerdict;
    try {
      integrity = await deps.integrity({
        platform: input.platform,
        token: input.integrityToken,
        nonce: oauthIntegrityNonce(input.deviceId, input.nonce),
      });
    } catch (error) {
      if (error instanceof ProblemError && error.code === 'integrity_failed') {
        await refuse(input, identity, fingerprint, 'integrity_failed');
      }
      throw error;
    }

    const device: SignInDevice = {
      fingerprintHash: fingerprint,
      platform: input.platform,
      integrity,
      ip: input.ip,
      clientKind: input.clientKind,
      model: input.details?.model ?? null,
      osVersion: input.details?.osVersion ?? null,
      city: input.details?.city ?? null,
    };
    return decide(input, identity, device, true);
  };

  /** The live link and its account, or 401: the link token is this step's credential. */
  const linkOf = async (token: string) => {
    const link = await deps.links.read(token);
    if (!link) throw unauthenticated();
    const account = await withMemberTx(deps.database, link.memberId, (tx) =>
      deps.store.accountById(tx, link.memberId, link.provider),
    );
    if (!account) throw unauthenticated();
    return { link, account };
  };

  /** `POST /v1/auth/oauth/link/start` (GAP-MOD03-64): the S2 code by e-mail. */
  const linkStart = async (input: { linkToken: string; ip: string | null }): Promise<CodeSent> => {
    const { link, account } = await linkOf(input.linkToken);
    const sender = deps.sender;
    if (!sender) throw new ProblemError('dependency_unavailable');
    const issued = await deps.otp.issue({
      purpose: 'link_provider',
      channel: 'email',
      destination: account.email,
      userId: account.id,
      ip: input.ip,
    });
    await deps.links.update(input.linkToken, { ...link, otpChallengeId: issued.challengeId });
    await sender.send({
      to: account.email,
      code: issued.code,
      purpose: 'link_provider',
      locale: account.locale,
      expiresAt: issued.expiresAt,
      challengeId: issued.challengeId,
      memberId: account.id,
    });
    return { destinationHint: issued.hint, resendAt: issued.resendAt, expiresAt: issued.expiresAt };
  };

  /** Rule 8: a wrong password counts; the try that starts the pause answers 423. */
  const wrongPassword = async (account: OAuthAccount, ip: string | null, fingerprint: string) => {
    const until = await deps.lockout.recordWrongPassword(account.email, account.id, ip);
    await deps.attempts.recordAttempt(null, {
      memberId: account.id,
      identifierHash: accountSubject(account.email),
      method: 'password',
      success: false,
      failure: until ? 'locked' : 'invalid_credentials',
      fingerprintHash: fingerprint,
      ip,
    });
    return until
      ? new ProblemError('locked', { until: until.toISOString() })
      : new ProblemError('invalid_credentials');
  };

  /** `POST /v1/auth/oauth/link` (S2): prove the account, link, sign in on this device. */
  const link = async (input: {
    linkToken: string;
    proof: { password: string } | { code: string };
    ip: string | null;
  }): Promise<Session> => {
    const { link: pending, account } = await linkOf(input.linkToken);
    let linkedVia: 'link_password' | 'link_email_code';
    if ('password' in input.proof) {
      await deps.lockout.assertNotLocked(account.email, input.ip);
      // The same Argon2id work whether or not the account has a password (rule 4).
      const matches = await deps.passwords.verify(
        input.proof.password,
        account.passwordHash ?? (await deps.passwords.dummyHash()),
      );
      if (!matches || !account.passwordHash || account.mustChange) {
        throw await wrongPassword(account, input.ip, pending.device.fingerprintHash);
      }
      linkedVia = 'link_password';
    } else {
      if (!pending.otpChallengeId) throw new ProblemError('code_expired');
      const challenge = await deps.otp.verify({
        purpose: 'link_provider',
        channel: 'email',
        destination: account.email,
        code: input.proof.code,
      });
      if (challenge.id !== pending.otpChallengeId || challenge.userId !== account.id) {
        throw new ProblemError('code_expired');
      }
      linkedVia = 'link_email_code';
    }
    // Spent once: two links racing on one token, only one goes on.
    if (!(await deps.links.take(input.linkToken))) throw unauthenticated();

    const outcome = await withMemberTx(deps.database, account.id, async (tx) => {
      const linked = await deps.store.linkIdentity(tx, {
        memberId: account.id,
        provider: pending.provider,
        sub: pending.sub,
        email: pending.email,
        emailVerified: pending.emailVerified,
        isPrivateRelay: pending.isPrivateRelay,
        nameShared: false,
        linkedVia,
      });
      if (linked === 'conflict') throw new ProblemError('provider_conflict');
      return deps.signInMember(tx, {
        member: account,
        method: pending.provider,
        identifierHash: subjectHash(pending.sub),
        // A link stored before P-0517 has no kind: app, the safe side.
        device: { ...pending.device, clientKind: pending.device.clientKind ?? 'app' },
      });
    });
    await outcome.afterCommit();
    // The "provider linked" e-mail waits for MOD-11's template (GAP-MOD03-31).
    return outcome;
  };

  return { signIn, linkStart, link };
};

/** The new account lost a race for its identity: roll it back and decide again. */
class RaceLost extends Error {
  constructor() {
    super('provider identity linked meanwhile');
    this.name = 'RaceLost';
  }
}

export type OAuthSignIn = ReturnType<typeof createOAuthSignIn>;
