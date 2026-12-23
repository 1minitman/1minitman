import { z } from '@hono/zod-openapi';
import { PENDING_ACTION_KINDS, PendingActionSummarySchema } from './pending-actions';
import { MEMBER_ROLE_VALUES } from './catalogues';
import { UPGRADE_FLOWS } from './member-profile';
import { IdSchema, IsoCountrySchema, TimestampSchema } from './primitives';

// MOD-10-API-07 (P-0514; TRX-301; MOD-10 plan §4.1, §4.3 rules 10, 11 and 21): the member's lapse
// choices (BL6), international countries (GD2) and cross-border safety briefing (GD3).

/** At most this many ids in one lapse-choices write (the largest media cap is 30, Gold's 20 + 10). */
export const LAPSE_KEPT_MEDIA_MAX = 30;
/** At most this many conversations in one write; the cap itself comes from the new role. */
export const LAPSE_KEPT_CONVERSATIONS_MAX = 200;
/** GD2's own ceiling (rule 21); the role's `discovery.international_countries` applies too. */
export const INTERNATIONAL_COUNTRIES_MAX = 5;
/** GD3 shows four cards; all four are viewed before the confirm tick (rule 21). */
export const SAFETY_BRIEFING_CARDS = [1, 2, 3, 4] as const;

const distinct = <T>(values: readonly T[]) => new Set(values).size === values.length;

export const LapseChoicesPutSchema = z
  .object({
    kept_media_ids: z
      .array(IdSchema)
      .max(LAPSE_KEPT_MEDIA_MAX)
      .refine(distinct, { message: 'each medium once' })
      .openapi({ description: 'Photos and clips to keep; the main photo must be among them.' }),
    kept_conversation_ids: z
      .array(IdSchema)
      .max(LAPSE_KEPT_CONVERSATIONS_MAX)
      .refine(distinct, { message: 'each conversation once' })
      .openapi({ description: 'Open conversations to keep; the rest become read-only.' }),
  })
  .strict()
  .openapi('LapseChoicesPut');

export const LapseChoicesSchema = z
  .object({
    subscription_id: IdSchema,
    to_role: z.enum(MEMBER_ROLE_VALUES),
    kept_media_ids: z.array(IdSchema),
    kept_conversation_ids: z.array(IdSchema),
    hide_until: TimestampSchema,
    saved_at: TimestampSchema,
  })
  .openapi('LapseChoices');

/** `GET /v1/me/lapse-choices` (BL6 read-back; P-0900, TRX-675). */
export const LapseChoicesViewSchema = z
  .object({
    subscription_id: IdSchema,
    /** When the plan lapses: the period end, or the grace end. */
    lapse_at: TimestampSchema,
    /** The role after the lapse (`role_after_lapse`). */
    to_role: z.enum(MEMBER_ROLE_VALUES),
    /** That role's limits from `role_entitlements`; null is no limit. */
    limits: z.object({
      photos: z.number().int().nonnegative().nullable(),
      clips: z.number().int().nonnegative().nullable(),
      conversations: z.number().int().nonnegative().nullable(),
    }),
    /** The saved choice for this lapse, or null. */
    choice: LapseChoicesSchema.nullable(),
    /**
     * The saved choice's, else what a save now would get (the lapse plus
     * `lapse.hide_extras_days`, at most 90 days from now); null while that key is unset.
     */
    hide_until: TimestampSchema.nullable(),
  })
  .openapi('LapseChoicesView');

export const InternationalPutSchema = z
  .object({
    countries: z
      .array(IsoCountrySchema)
      .max(INTERNATIONAL_COUNTRIES_MAX)
      .refine(distinct, { message: 'each country once' })
      .openapi({ description: 'In the order shown; an empty list clears them.' }),
  })
  .strict()
  .openapi('InternationalPut');

export const InternationalSchema = z
  .object({ countries: z.array(IsoCountrySchema) })
  .openapi('International');

export const SafetyBriefingAckPutSchema = z
  .object({
    cards_viewed: z
      .array(z.number().int().min(1).max(SAFETY_BRIEFING_CARDS.length))
      .min(1)
      .max(SAFETY_BRIEFING_CARDS.length)
      .refine(distinct, { message: 'each card once' }),
    briefing_version: z
      .number()
      .int()
      .positive()
      .openapi({ description: 'The version shown (GAP-MOD10-45: its source is not set yet).' }),
  })
  .strict()
  .openapi('SafetyBriefingAckPut');

export const SafetyBriefingAckSchema = z
  .object({
    briefing_version: z.number().int().positive(),
    cards_viewed: z.array(z.number().int()),
    acknowledged_at: TimestampSchema,
    expires_at: TimestampSchema,
  })
  .openapi('SafetyBriefingAck');

// P-0877 (TRX-652; GAP-MOD10-01, TRX-068): D15's steps still needed and the action that opened
// the paywall (P6, GD6).

/**
 * Each upgrade flow's steps, in order (coordinator, 23 Dec 2026, from the plans' fragments): P1–P4
 * lifestyle, career, preferences, media [MOD-04 plan §3] then P5 pay; GD2 international, GD3
 * safety_briefing [MOD-10 plan §3], GD4 media [MOD-04 plan §3], GD5 pay. `phone_check` is not at
 * launch (OD-06). `pay` is done when the plan is held; the others when `upgrade_progress` has them.
 */
export const UPGRADE_FLOW_STEPS = {
  premium: ['lifestyle', 'career', 'preferences', 'media', 'pay'],
  gold: ['international', 'safety_briefing', 'media', 'pay'],
} as const;
export const UPGRADE_PLANS = UPGRADE_FLOWS;
/** The steps `GET /v1/upgrade` shows: `upgrade_progress`'s, without `phone_check` (OD-06). */
export const UPGRADE_VIEW_STEPS = [
  'lifestyle',
  'career',
  'preferences',
  'media',
  'international',
  'safety_briefing',
  'pay',
] as const;
export type UpgradePlan = (typeof UPGRADE_PLANS)[number];
export type UpgradeStep = (typeof UPGRADE_VIEW_STEPS)[number];

/** The kinds each paid gate takes (coordinator, 23 Dec 2026); the Black Badge gate is MOD-06's. */
export const UPGRADE_GATE_KINDS = {
  premium: ['like', 'somewhat', 'open_profile', 'open_chat', 'keep_talking'],
  gold: ['direct_spec', 'go_international'],
} as const;

export const UpgradeQuerySchema = z.object({ plan: z.enum(UPGRADE_PLANS) }).openapi('UpgradeQuery');

export const UpgradeViewSchema = z
  .object({
    plan: z.enum(UPGRADE_PLANS),
    held: z.boolean().openapi({ description: 'The member holds this plan or a higher one.' }),
    steps: z
      .array(z.object({ step: z.enum(UPGRADE_VIEW_STEPS), done: z.boolean() }))
      .openapi({ description: 'The flow’s steps in order; empty once the plan is held.' }),
    next: z
      .enum(UPGRADE_VIEW_STEPS)
      .nullable()
      .openapi({ description: 'The first step not done.' }),
    pending_action: PendingActionSummarySchema.nullable().openapi({
      description:
        'The open action that opened this paywall. Once the plan is held it is delivered once: ' +
        'this read completes it and the app performs it (no server replay).',
    }),
    // P-0926 (TRX-701, GAP-MOD10-113): P4/GD4's slots, e.g. "Photos 4 of 20".
    media_limits: z
      .object({
        photos: z.number().int().nonnegative().nullable(),
        clips: z.number().int().nonnegative().nullable(),
      })
      .openapi({
        description:
          'The plan’s photo and clip slots (`media.photos_max`, `media.clips_max` for its role in ' +
          '`role_entitlements`), held or not; null is no limit.',
      }),
  })
  .openapi('UpgradeView');

export const PendingActionPostSchema = z
  .object({
    kind: z.enum(PENDING_ACTION_KINDS),
    gate: z.enum(UPGRADE_PLANS),
    target_user_id: z.uuid().optional(),
    target_ref: z.uuid().optional(),
  })
  .strict()
  .openapi('PendingActionPost');
