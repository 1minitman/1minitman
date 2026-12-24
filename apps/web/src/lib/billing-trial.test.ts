import { describe, expect, it } from 'vitest';
import {
  trialLive,
  trialRefusalKey,
  trialStageOf,
  type MemberTrial,
  type TrialEligibility,
} from './billing-trial';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const HOUR = 3_600_000;
const trial = (endsInHours: number, over: Partial<MemberTrial> = {}): MemberTrial => ({
  started_at: '2026-12-20T12:00:00.000Z',
  ends_at: new Date(NOW + endsInHours * HOUR).toISOString(),
  converted_at: null,
  cancelled_at: null,
  ...over,
});
const eligibility = (over: Partial<TrialEligibility> = {}): TrialEligibility => ({
  eligible: false,
  trial_days: 7,
  reason: null,
  trial: null,
  ...over,
});

describe('P-0920: the trial stage', () => {
  it('a live trial: started, its last day under 24 hours by the member clock, or cancelled', () => {
    expect([
      trialStageOf(eligibility({ trial: trial(48) }), NOW),
      trialStageOf(eligibility({ trial: trial(23) }), NOW),
      trialStageOf(eligibility({ trial: trial(25) }), NOW),
      trialStageOf(
        eligibility({ trial: trial(48, { cancelled_at: '2026-12-23T00:00:00Z' }) }),
        NOW,
      ),
    ]).toEqual(['started', 'lastDay', 'started', 'cancelled']);
  });

  it('no live trial: the offer when eligible; else why, or nothing', () => {
    expect([
      trialStageOf(eligibility({ eligible: true }), NOW),
      trialStageOf(eligibility({ reason: 'trial_already_used' }), NOW),
      trialStageOf(eligibility({ reason: 'verification_required' }), NOW),
      trialStageOf(eligibility({ reason: 'identity_unavailable' }), NOW),
      trialStageOf(eligibility({ reason: 'subscription_exists' }), NOW),
      trialStageOf(eligibility({ reason: 'no_trial_price' }), NOW),
      trialStageOf(undefined, NOW),
    ]).toEqual(['offer', 'used', 'badgeFirst', 'unavailable', null, null, null]);
  });

  it('a converted or ended trial is not live, and offers by its reason instead', () => {
    const converted = trial(48, { converted_at: '2026-12-23T00:00:00Z' });
    expect([
      trialLive(converted, NOW),
      trialLive(trial(-1), NOW),
      trialLive(trial(1), NOW),
      trialLive(null, NOW),
      trialStageOf(eligibility({ trial: converted, reason: 'trial_already_used' }), NOW),
    ]).toEqual([false, false, true, false, 'used']);
  });

  it('each refusal of the start or the cancel has its own line', () => {
    expect(
      [
        'trial_already_used',
        'verification_required',
        'illegal_state',
        'dependency_unavailable',
        'not_found',
      ].map(trialRefusalKey),
    ).toEqual([
      'web.billing.trial.used',
      'web.billing.offer.badgeFirst',
      'web.billing.offer.exists',
      'web.billing.trial.unavailable',
      null,
    ]);
  });
});
