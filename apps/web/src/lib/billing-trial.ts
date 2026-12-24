// MOD-10 B11/BL7 on the web (P-0920; TRX-695): the Premium free trial. Pure rules, no React.
// `GET /v1/billing/trial` says whether the member may start it and answers their live trial;
// `POST /v1/billing/trial/start` starts it (no card, 202), `/trial/cancel` stops the reminder
// (Premium stays until `ends_at`). Keeping Premium is P-0905's Start, which converts the trial at
// once (billing.sync, P-0513, P-0943). Rulings: coordinator, 24 Dec 2026.

import type { MessageKey } from './i18n';

/** `MemberTrial`. */
export interface MemberTrial {
  started_at: string;
  ends_at: string;
  converted_at: string | null;
  cancelled_at: string | null;
}

/** `TrialEligibility`. */
export interface TrialEligibility {
  eligible: boolean;
  trial_days: number;
  reason:
    | 'verification_required'
    | 'subscription_exists'
    | 'identity_unavailable'
    | 'trial_already_used'
    | 'no_trial_price'
    | null;
  trial: MemberTrial | null;
}

/** BL7's stages, and what the page shows when there is no trial to offer. */
export type TrialStage =
  'offer' | 'started' | 'lastDay' | 'cancelled' | 'used' | 'badgeFirst' | 'unavailable';

const DAY_MS = 86_400_000;

/** A trial that runs now: not converted to a plan and not over. */
export const trialLive = (trial: MemberTrial | null | undefined, now: number): boolean =>
  !!trial && trial.converted_at === null && Date.parse(trial.ends_at) > now;

/**
 * What the trial section shows, or null for nothing: a live trial first (cancelled, its last day
 * by the member's clock, or running), then the offer, then why it cannot be offered. A live plan
 * (`subscription_exists`) and no trial price (`no_trial_price`) show nothing (coordinator, Q2).
 */
export const trialStageOf = (
  eligibility: TrialEligibility | undefined,
  now: number,
): TrialStage | null => {
  if (!eligibility) return null;
  const trial = eligibility.trial;
  if (trial && trialLive(trial, now)) {
    if (trial.cancelled_at !== null) return 'cancelled';
    return Date.parse(trial.ends_at) - now < DAY_MS ? 'lastDay' : 'started';
  }
  if (eligibility.eligible) return 'offer';
  switch (eligibility.reason) {
    case 'trial_already_used':
      return 'used';
    case 'verification_required':
      return 'badgeFirst';
    case 'identity_unavailable':
      return 'unavailable';
    default:
      return null;
  }
};

/** The line for a refusal of the start or the cancel; null for the shared wording. */
export const trialRefusalKey = (reason: string): MessageKey | null => {
  switch (reason) {
    case 'trial_already_used':
      return 'web.billing.trial.used';
    case 'verification_required':
      return 'web.billing.offer.badgeFirst';
    case 'illegal_state':
      return 'web.billing.offer.exists';
    case 'dependency_unavailable':
      return 'web.billing.trial.unavailable';
    default:
      return null;
  }
};
