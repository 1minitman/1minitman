import type { BadgeStep } from './steps';

// Submit and fix as rules (MOD-06-API-05, P-0415, TRX-224; plan §4.3 rules 2, 12, 14). Pure.

/** The seeded `badge.sla_hours` (A12), used when the key has no usable value. */
export const DEFAULT_BADGE_SLA_HOURS = 24;

export const slaHoursOf = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1
    ? value
    : DEFAULT_BADGE_SLA_HOURS;

/** Every step but `pay` must be done before payment is checked (409 `badge_steps_incomplete`). */
export const missingBeforePay = (stepsDone: readonly BadgeStep[]): BadgeStep[] =>
  (['phone', 'consent', 'photo', 'face_check', 'about', 'vibe', 'media'] as const).filter(
    (step) => !stepsDone.includes(step),
  );

/** What the member has done since the needs-fix decision, for the derived steps. */
export interface SinceDecision {
  /** The main slot changed (or got a new asset) after `decided_at`, and its asset is accepted. */
  newMainPhotoAccepted: boolean;
  /** `profiles.updated_at` after `decided_at` (TRX-224: the "bio changed" proxy). */
  profileChanged: boolean;
}

/**
 * Rule 14: the one `fix_step` is redone. A recorded step (phone, consent, face_check, vibe) was
 * taken out of `steps_done` by the needs-fix decision, so it is redone once recorded again; a
 * derived one is redone when its state is newer than the decision: a new accepted main photo for
 * photo and media, a profile change for about. `pay` is never a fix step (no new charge).
 */
export const fixStepRedone = (
  fixStep: BadgeStep,
  stepsDone: readonly BadgeStep[],
  since: SinceDecision,
): boolean => {
  switch (fixStep) {
    case 'photo':
    case 'media':
      return since.newMainPhotoAccepted;
    case 'about':
      return since.profileChanged && stepsDone.includes('about');
    case 'pay':
      return false;
    default:
      return stepsDone.includes(fixStep);
  }
};

/** B10's refund state, from a `refunds.status` (none when there is no refund). */
export type RefundState = 'none' | 'pending' | 'succeeded' | 'failed';

export const refundStateOf = (status: string | null): RefundState => {
  switch (status) {
    case null:
      return 'none';
    case 'succeeded':
      return 'succeeded';
    case 'failed':
    case 'cancelled':
      return 'failed';
    default:
      // pending_approval, pending, processing: not settled yet.
      return 'pending';
  }
};
