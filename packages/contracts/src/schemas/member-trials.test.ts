import { describe, expect, test } from 'bun:test';
import { MEMBER_TRIAL_ROUTES } from '../routes/member-trials';
import { MemberTrialSchema } from './member-billing';
import { TRIAL_REFUSALS, TrialEligibilitySchema } from './member-trials';

// MOD-10-API-06 (P-0513): the trial bodies and the routes' place and rate-limit policies.

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;
const trial = {
  started_at: '2026-12-14T00:00:00.000Z',
  ends_at: '2026-12-17T00:00:00.000Z',
  converted_at: null,
  cancelled_at: null,
};

describe('member trials', () => {
  test('eligibility: a known reason or none, whole days, the live trial or null', () => {
    expect([
      TRIAL_REFUSALS,
      ok(TrialEligibilitySchema, { eligible: true, trial_days: 3, reason: null, trial: null }),
      ok(TrialEligibilitySchema, {
        eligible: false,
        trial_days: 3,
        reason: 'trial_already_used',
        trial,
      }),
      ok(TrialEligibilitySchema, { eligible: false, trial_days: 3, reason: 'other', trial: null }),
      ok(TrialEligibilitySchema, { eligible: true, trial_days: -1, reason: null, trial: null }),
      ok(MemberTrialSchema, { ...trial, cancelled_at: '2026-12-15T00:00:00.000Z' }),
      ok(MemberTrialSchema, { started_at: trial.started_at }),
    ]).toEqual([
      [
        'verification_required',
        'subscription_exists',
        'identity_unavailable',
        'trial_already_used',
        'no_trial_price',
      ],
      true,
      true,
      false,
      false,
      true,
      false,
    ]);
  });

  test('the three routes and their policies', () => {
    expect(
      MEMBER_TRIAL_ROUTES.map((route) => [
        `${route.method.toUpperCase()} ${route.path}`,
        (route as Record<string, unknown>)['x-rate-limit-policy'],
      ]),
    ).toEqual([
      ['GET /billing/trial', 'billing.reads'],
      ['POST /billing/trial/start', 'billing.trial'],
      ['POST /billing/trial/cancel', 'billing.trial'],
    ]);
  });
});
