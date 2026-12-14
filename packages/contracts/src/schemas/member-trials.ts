import { z } from '@hono/zod-openapi';
import { TimestampSchema } from './primitives';

// MOD-10-API-06 (P-0513; TRX-300; MOD-10 plan §4.1 BL7, §4.3 rule 12): the Premium trial, once per
// verified person. The web trial takes no card; it converts when the member subscribes.

/** Why a member may not start the trial, in the order it is checked. */
export const TRIAL_REFUSALS = [
  'verification_required',
  'subscription_exists',
  'identity_unavailable',
  'trial_already_used',
  'no_trial_price',
] as const;

export const MemberTrialSchema = z
  .object({
    started_at: TimestampSchema,
    ends_at: TimestampSchema,
    cancelled_at: TimestampSchema.nullable(),
  })
  .openapi('MemberTrial');

/**
 * The trial a start answers (202): `starting` until billing.sync grants Premium (a few seconds;
 * the app hears `entitlements.changed`), then `active`.
 */
export const TrialStartedSchema = z
  .object({
    trial: z.enum(['starting', 'active']),
    started_at: TimestampSchema,
    ends_at: TimestampSchema,
  })
  .openapi('TrialStarted');

export const TrialEligibilitySchema = z
  .object({
    eligible: z.boolean(),
    trial_days: z.number().int().min(0),
    /** The first reason it is refused; null when eligible. */
    reason: z.enum(TRIAL_REFUSALS).nullable(),
    /** The member's live trial (B11, BL7), if any. */
    trial: MemberTrialSchema.nullable(),
  })
  .openapi('TrialEligibility');
