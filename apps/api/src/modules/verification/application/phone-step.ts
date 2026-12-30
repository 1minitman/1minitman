import { ProblemError } from '../../../platform/errors';
import { destinationHash, type OtpService } from '../../member-identity';
import { refusedPhoneType, type BadgePhoneChannel } from '../domain/phone-step';
import type {
  BadgeCodeSender,
  BadgeTracking,
  NumberTypeLookup,
  PendingPhones,
  PhoneStepStore,
} from './phone-step-ports';

// MOD-06-API-03 (P-0413, TRX-223): B1 and B2, the phone step of the Black Badge (MOD-06 plan
// §4.1, rules 5 and 6) on MOD-03's one-time code service (purpose `phone_verify`). The code goes
// out through the phone sender; until MOD-11 has a template for it the sender is unwired and both
// routes answer 503 before anything is looked up or sent (GAP-MOD03-36's precedent).

/** One counted hit of a rate-limit policy for a subject (`checkRateLimit`). */
export type PhoneStepLimiter = (
  policy: 'sms.country' | 'sms.global',
  subject: string,
) => Promise<
  | { outcome: 'allowed' | 'skipped' }
  | { outcome: 'limited' | 'locked'; retryAfterSeconds: number }
  | { outcome: 'unavailable'; refuse: boolean }
>;

export interface PhoneStepDeps {
  otp: Pick<OtpService, 'issue' | 'verifyChallenge'>;
  store: PhoneStepStore;
  lookup: NumberTypeLookup;
  pending: PendingPhones;
  tracking: BadgeTracking;
  sender?: BadgeCodeSender;
  /**
   * P-1049 (TRX-825): the per-country and total caps on paid sends (`sms.country`, `sms.global`),
   * and the countries a code may go to (`sms.allowed_countries`, seeded from the launch markets).
   */
  limit: PhoneStepLimiter;
  allowedCountries: () => Promise<readonly string[]>;
  now?: () => Date;
  /**
   * P-1298 (TRX-1072): the pending number could not be removed after the phone was verified. The
   * number is saved by then and the key lapses with the code, so the confirm still answers 200
   * (coordinator, 30 Dec 2026); this only reports it.
   */
  onPendingDropError?: (error: unknown) => void;
}

const refuseOverLimit = async (
  limit: PhoneStepLimiter,
  policy: 'sms.country' | 'sms.global',
  subject: string,
) => {
  const check = await limit(policy, subject);
  if (check.outcome === 'limited' || check.outcome === 'locked') {
    throw new ProblemError('rate_limited', { retry_after_seconds: check.retryAfterSeconds });
  }
  if (check.outcome === 'unavailable' && check.refuse) {
    throw new ProblemError('dependency_unavailable');
  }
};

const fieldError = (path: string, code: 'voip_blocked' | 'not_allowed', message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

export const createPhoneStep = (deps: PhoneStepDeps) => {
  const now = deps.now ?? (() => new Date());
  const sender = () => {
    if (!deps.sender) throw new ProblemError('dependency_unavailable');
    return deps.sender;
  };

  return {
    async start(
      memberId: string,
      input: { e164: string; channel: BadgePhoneChannel; badgeContext?: unknown },
    ) {
      const send = sender();
      const line = await deps.lookup.lookup(input.e164);
      if (refusedPhoneType(line.type)) {
        throw fieldError('e164', 'voip_blocked', 'VoIP and virtual numbers cannot be used.');
      }
      const allowed = new Set((await deps.allowedCountries()).map((iso) => iso.toUpperCase()));
      const { locale, country } = await deps.store.inTransaction(memberId, async (tx) => {
        // P-1049 (M4): a number another account holds is not told here: the answer is the same,
        // and `number_in_use` comes only at confirm, once the code proved the number is theirs.
        const country = await tx.countryOf(input.e164);
        // A country outside `sms.allowed_countries` (or not in the catalogue) is refused before
        // anything is counted or sent.
        if (!country || !allowed.has(country.toUpperCase())) {
          throw fieldError('e164', 'not_allowed', 'Numbers from this country are not supported.');
        }
        // Every step saves (rule 4): the first step of an application opens its draft.
        await deps.tracking.ensureDraft(tx.tx, memberId, input.badgeContext);
        return { locale: await tx.locale(), country };
      });
      // P-1049: the country's and the service's daily caps on paid sends, before the code exists.
      await refuseOverLimit(deps.limit, 'sms.country', country);
      await refuseOverLimit(deps.limit, 'sms.global', 'all');
      const issued = await deps.otp.issue({
        purpose: 'phone_verify',
        channel: input.channel,
        destination: input.e164,
        userId: memberId,
      });
      const seconds = Math.max(1, Math.ceil((issued.expiresAt.getTime() - now().getTime()) / 1000));
      await deps.pending.put(
        issued.challengeId,
        {
          memberId,
          e164: input.e164,
          channel: input.channel,
          type: line.type,
          carrier: line.carrier,
        },
        seconds,
      );
      await send.send({
        to: input.e164,
        channel: input.channel,
        code: issued.code,
        purpose: 'phone_verify',
        locale,
        expiresAt: issued.expiresAt,
      });
      return { challenge_id: issued.challengeId, resend_at: issued.resendAt.toISOString() };
    },

    async confirm(
      memberId: string,
      input: { challengeId: string; code: string; badgeContext?: unknown },
    ) {
      sender();
      const pending = await deps.pending.get(input.challengeId);
      // Another member's challenge, or one this step did not start, is as good as expired.
      if (!pending || pending.memberId !== memberId) throw new ProblemError('code_expired');
      const challenge = await deps.otp.verifyChallenge({
        purpose: 'phone_verify',
        channel: pending.channel,
        challengeId: input.challengeId,
        code: input.code,
      });
      if (
        challenge.userId !== memberId ||
        challenge.destinationHash !== destinationHash(pending.channel, pending.e164)
      ) {
        throw new ProblemError('code_expired');
      }
      const saved = await deps.store.inTransaction(memberId, async (tx) => {
        const application = await deps.tracking.ensureDraft(tx.tx, memberId, input.badgeContext);
        const country = await tx.countryOf(pending.e164);
        if (!country) throw new ProblemError('code_expired');
        const verified = await tx.saveVerified({
          e164: pending.e164,
          country,
          channel: pending.channel,
          type: pending.type,
          carrier: pending.carrier,
        });
        // Rule 5: another account verified the number while the code was out.
        if (!verified) throw new ProblemError('number_in_use');
        await tx.recordVerification(application?.id ?? null);
        await deps.tracking.markStepDone(tx.tx, memberId, 'phone');
        return deps.tracking.readApplicationView(tx.tx, memberId);
      });
      try {
        await deps.pending.drop(input.challengeId);
      } catch (error) {
        deps.onPendingDropError?.(error);
      }
      // The application after the step; null when the phone was verified outside one.
      return { application: saved };
    },
  };
};

export type PhoneStep = ReturnType<typeof createPhoneStep>;
