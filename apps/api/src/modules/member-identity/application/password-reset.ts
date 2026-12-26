import type { ClientKind } from '../../../platform/auth/principals';
import { ProblemError } from '../../../platform/errors';
import type { CodeEmailSender } from './credential-ports';
import type { OtpService } from './otp-service';

/*
 * Password reset, R1-R4 (MOD-03-API-05; rules 4, 5, 12; GAP-MOD03-23, TRX-143).
 *
 * Start answers the same whether or not the address has an account (rule 4): an unknown address,
 * a deleted account, or a suspended or banned one does the same work (cool-down, send count, an
 * Argon2id-hashed code, an `otp_challenges` and a `password_resets` row, both without a member),
 * and only the email is skipped. Its answer is held until `startFloorMs` after the request began, on
 * both paths alike (P-1051, TRX-827), so the email's own work does not show in the time to answer.
 * Verify spends the code and answers a single-use reset token.
 * Complete checks the new password, ends every session of the member (a reset usually follows a
 * take-over, so there is no "keep my other devices"), sets the password and signs this device in.
 */

/** Account statuses that may reset (TRX-143 E); the rest are treated as unknown. */
export const RESETTABLE_STATUSES = [
  'onboarding',
  'active',
  'restricted',
  'deletion_pending',
] as const;

export interface ResetAccount {
  userId: string;
  status: string;
  locale: 'en' | 'pcm' | 'fr';
}

export interface ResetStore {
  /** The member with this address, unless deleted; null otherwise. */
  findAccount(email: string): Promise<ResetAccount | null>;
  /** A `password_resets` row (`source = forgot`); `userId` null for an unknown address. */
  recordRequest(input: {
    userId: string | null;
    challengeId: string;
    ip: string | null;
  }): Promise<string>;
  /** The reset a verified challenge belongs to. */
  resetForChallenge(
    challengeId: string,
  ): Promise<{ resetId: string; userId: string | null } | null>;
  /**
   * Sets the password (`must_change` false), marks the reset completed (`signed_out_others`)
   * and queues N19, in one transaction; false when the reset is unknown or already completed,
   * or when the member's status (read under a row lock) may no longer reset.
   */
  complete(grant: ResetGrant, passwordHash: string): Promise<boolean>;
}

/** What a reset token stands for. */
export interface ResetGrant {
  resetId: string;
  userId: string;
}

/** `reset:{sha256(token)}` → the grant, for the code's lifetime; taken once (TRX-143 C). */
export interface ResetTokens {
  issue(grant: ResetGrant, ttlSeconds: number): Promise<string>;
  peek(token: string): Promise<ResetGrant | null>;
  /** Removes and returns the grant; null when another request took it first. */
  take(token: string): Promise<ResetGrant | null>;
}

/** Ends every session of the member: deny, then revoke (`password_changed`). #167's sign-out. */
export interface SessionEnder {
  endAll(memberId: string): Promise<void>;
}

export interface ResetSessionTokens {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

/** Opens a session with `auth_method = reset`. #160's token service. */
export interface SessionStarter {
  start(input: {
    memberId: string;
    ip: string | null;
    /** `web` when R3 came in web mode (`X-Client-Mode: web`); else `app`. */
    clientKind: ClientKind;
  }): Promise<ResetSessionTokens>;
}

export interface PasswordResetDeps {
  otp: Pick<OtpService, 'issue' | 'verify'>;
  store: ResetStore;
  tokens: ResetTokens;
  newPassword: (raw: string) => Promise<string>;
  otpTtlMinutes: () => Promise<number>;
  /** Absent until MOD-11 seeds the code template (GAP-MOD03-24): start answers 503. */
  sender?: CodeEmailSender;
  /** The token service's ports (`resetSessionPorts`, P-0998); absent without the JWT key pair: 503. */
  sessions?: { ender: SessionEnder; starter: SessionStarter };
  /**
   * P-1051 (TRX-827): the least time, in ms, a start takes to answer, for every address
   * (`RESET_START_FLOOR_MS` in the app); absent (test fakes), no wait.
   */
  startFloorMs?: number;
  /** The clock and the wait the floor uses; real ones unless a test gives its own. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The start's answer floor in the app (P-1051): above the time the email's work (seal and outbox
 * row) takes, so a known and an unknown address answer after the same time.
 */
export const RESET_START_FLOOR_MS = 300;

/** Rule 2: addresses are trimmed and lower-cased. */
export const normaliseEmail = (email: string) => email.trim().toLowerCase();

export const createPasswordReset = (deps: PasswordResetDeps) => {
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /** Waits out the rest of the floor from `startedAt`; the same wait for every address. */
  const answerAtFloor = async (startedAt: number) => {
    const rest = (deps.startFloorMs ?? 0) - (now() - startedAt);
    if (rest > 0) await sleep(rest);
  };
  return {
    async start(input: { email: string; ip: string | null }) {
      const sender = deps.sender;
      if (!sender) throw new ProblemError('dependency_unavailable');
      const startedAt = now();
      const email = normaliseEmail(input.email);
      const account = await deps.store.findAccount(email);
      const member =
        account && (RESETTABLE_STATUSES as readonly string[]).includes(account.status)
          ? account
          : null;
      const issued = await deps.otp.issue({
        purpose: 'password_reset',
        channel: 'email',
        destination: email,
        userId: member?.userId ?? null,
        ip: input.ip,
      });
      await deps.store.recordRequest({
        userId: member?.userId ?? null,
        challengeId: issued.challengeId,
        ip: input.ip,
      });
      if (member) {
        await sender.send({
          to: email,
          code: issued.code,
          purpose: 'password_reset',
          locale: member.locale,
          expiresAt: issued.expiresAt,
          challengeId: issued.challengeId,
          memberId: member.userId,
        });
      }
      await answerAtFloor(startedAt);
      return { resendAt: issued.resendAt, expiresAt: issued.expiresAt };
    },

    async verify(input: { email: string; code: string }) {
      const challenge = await deps.otp.verify({
        purpose: 'password_reset',
        channel: 'email',
        destination: normaliseEmail(input.email),
        code: input.code,
      });
      const reset = await deps.store.resetForChallenge(challenge.id);
      // A challenge without a member was never sent; a guessed code on it is answered as expired.
      if (!reset?.userId) throw new ProblemError('code_expired');
      const ttlSeconds = (await deps.otpTtlMinutes()) * 60;
      const token = await deps.tokens.issue(
        { resetId: reset.resetId, userId: reset.userId },
        ttlSeconds,
      );
      return { resetToken: token, expiresAt: new Date(Date.now() + ttlSeconds * 1000) };
    },

    async complete(input: {
      resetToken: string;
      newPassword: string;
      ip: string | null;
      clientKind: ClientKind;
    }) {
      const sessions = deps.sessions;
      if (!sessions) throw new ProblemError('dependency_unavailable');
      const grant = await deps.tokens.peek(input.resetToken);
      if (!grant) throw new ProblemError('unauthenticated');
      // The password is checked before anything changes, so a refused one can be retried.
      const hash = await deps.newPassword(input.newPassword);
      // Rule 12 and TRX-143 D: every session ends first. If the deny list fails this answers 503
      // with the token unspent and the password unchanged, so no old session outlives a reset.
      await sessions.ender.endAll(grant.userId);
      const taken = await deps.tokens.take(input.resetToken);
      if (!taken) throw new ProblemError('unauthenticated');
      // A member suspended or banned since start is refused here, as an unknown one would be.
      if (!(await deps.store.complete(taken, hash))) throw new ProblemError('unauthenticated');
      // A session opened with the old password between the first end and the commit ends too.
      await sessions.ender.endAll(taken.userId);
      return sessions.starter.start({
        memberId: taken.userId,
        ip: input.ip,
        clientKind: input.clientKind,
      });
    },
  };
};

export type PasswordReset = ReturnType<typeof createPasswordReset>;
