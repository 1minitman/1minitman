import { z } from '@hono/zod-openapi';
import { cursorPage, listQuerySchema } from './pagination';
import { AdminReasonSchema } from './admin';
import { E164Schema } from './primitives';

// Black Badge verification (MOD-06-API-01, P-0409; MOD-06 plan §4.1; TRX-220, TRX-026 for the
// admin paths of GAP-MOD06-07, TRX-070 for the vibe suggestions). The value lists mirror the
// schema's CHECKs and enums (`@1minitman/db` `schema/badge.ts`); the contracts package does not
// depend on the database package.

export const BADGE_STATUSES = [
  'draft',
  'submitted',
  'in_review',
  'needs_fix',
  'approved',
  'not_approved',
  'withdrawn',
] as const;
export const BadgeStatusSchema = z.enum(BADGE_STATUSES).openapi('BadgeStatus');

/** The stepper B1–B9 in order (`badge_step_t`). */
export const BADGE_STEPS = [
  'phone',
  'consent',
  'photo',
  'face_check',
  'about',
  'vibe',
  'media',
  'pay',
] as const;
export const BadgeStepSchema = z.enum(BADGE_STEPS).openapi('BadgeStep');

/** Where B0 was entered from (`badge_applications.trigger_surface`, migration 0059). */
export const BADGE_TRIGGER_SURFACES = [
  'like',
  'somewhat',
  'open_profile',
  'chat',
  'likes_tab',
  'banner',
  'daily_limit',
  'help_article',
  'maybe_match',
  'spotlight',
  'verification_status',
] as const;
export const BadgeTriggerSurfaceSchema = z
  .enum(BADGE_TRIGGER_SURFACES)
  .openapi('BadgeTriggerSurface');

export const PENDING_ACTION_KINDS = [
  'like',
  'somewhat',
  'open_profile',
  'open_chat',
  'keep_talking',
  'direct_spec',
  'go_international',
] as const;
export const PENDING_ACTION_GATES = ['black_badge', 'premium', 'gold'] as const;

export const PendingActionInputSchema = z
  .object({
    kind: z.enum(PENDING_ACTION_KINDS),
    gate: z.enum(PENDING_ACTION_GATES),
    target_user_id: z.uuid().optional(),
    target_ref: z.uuid().optional(),
  })
  .strict()
  .openapi('PendingActionInput');

/**
 * TRX-220: what the member was doing when B0 opened. Accepted on every badge step call; read only
 * when the member has no open application, in which case that call creates the `draft` row and
 * its `pending_actions` row in one transaction. With an open application it is ignored, so a
 * resumed flow never moves its trigger.
 */
export const BadgeContextSchema = z
  .object({
    trigger_surface: BadgeTriggerSurfaceSchema,
    pending_action: PendingActionInputSchema.optional(),
  })
  .strict()
  .openapi('BadgeContext', {
    description:
      'TRX-220: read only when no application is open; that call then creates the draft and its pending action.',
  });

const badgeContext = { badge_context: BadgeContextSchema.optional() };

export const BadgeApplicationSchema = z
  .object({
    id: z.uuid(),
    status: BadgeStatusSchema,
    steps_done: z.array(BadgeStepSchema),
    current_step: BadgeStepSchema,
    trigger_surface: BadgeTriggerSurfaceSchema.nullable(),
    fix_step: BadgeStepSchema.nullable(),
    submitted_at: z.iso.datetime().nullable(),
    sla_due_at: z.iso.datetime().nullable(),
  })
  .openapi('BadgeApplication');

export const BadgePriceSchema = z
  .object({ amount_usd_cents: z.number().int().positive(), currency: z.literal('USD') })
  .openapi('BadgePrice');

export const PendingActionSummarySchema = z
  .object({
    kind: z.enum(PENDING_ACTION_KINDS),
    gate: z.enum(PENDING_ACTION_GATES),
    target_user_id: z.uuid().nullable(),
    target_ref: z.uuid().nullable(),
    created_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
  })
  .openapi('PendingActionSummary');

/** `GET /v1/badge` (B0): creates no row. */
export const BadgeOverviewSchema = z
  .object({
    application: BadgeApplicationSchema.nullable().openapi({
      description: 'The open application, else the latest one, else null.',
    }),
    price: BadgePriceSchema.nullable().openapi({
      description: 'Null until MOD-10 serves the price (GAP-MOD06-12, PLACEHOLDER).',
    }),
    pending_action: PendingActionSummarySchema.nullable(),
  })
  .openapi('BadgeOverview');

export const PhoneStartSchema = z
  .object({
    e164: E164Schema,
    channel: z.enum(['sms', 'whatsapp']),
    ...badgeContext,
  })
  .strict()
  .openapi('BadgePhoneStart');

export const PhoneChallengeSchema = z
  .object({ challenge_id: z.uuid(), resend_at: z.iso.datetime() })
  .openapi('BadgePhoneChallenge');

export const PhoneConfirmSchema = z
  .object({
    challenge_id: z.uuid(),
    code: z.string().regex(/^[0-9]{4,8}$/),
    ...badgeContext,
  })
  .strict()
  .openapi('BadgePhoneConfirm');

/** The application after a step call. */
export const BadgeStepResultSchema = z
  // Null when the step ran outside an application (no open one and no `badge_context`; P-0413).
  .object({ application: BadgeApplicationSchema.nullable() })
  .openapi('BadgeStepResult');

export const LivenessSessionRequestSchema = z
  .object({ ...badgeContext })
  .strict()
  .openapi('BadgeLivenessSessionRequest');

export const LivenessSessionSchema = z
  .object({
    session_id: z.string().min(1),
    /** Short-lived credentials for the vendor's client component; never stored. */
    client: z.record(z.string(), z.string()),
    tries_left: z.number().int().min(0).max(3),
  })
  .openapi('BadgeLivenessSession');

export const LivenessResultRequestSchema = z
  .union([
    z.object({ session_id: z.string().min(1) }).strict(),
    z.object({ manual_review: z.literal(true) }).strict(),
  ])
  .openapi('BadgeLivenessResultRequest');

export const LivenessResultSchema = z
  .object({
    result: z.enum(['pass', 'fail', 'review']),
    tries_left: z.number().int().min(0).max(3),
    application: BadgeApplicationSchema,
  })
  .openapi('BadgeLivenessResult');

export const VIBES_MIN = 3;
export const VIBES_MAX = 10;

export const VibesPutSchema = z
  .object({
    vibe_tag_ids: z
      .array(z.number().int().positive())
      .min(VIBES_MIN)
      .max(VIBES_MAX)
      .refine((ids) => new Set(ids).size === ids.length, { message: 'each tag once' }),
    ...badgeContext,
  })
  .strict()
  .openapi('VibesPut');

export const VibesSchema = z
  .object({
    vibe_tag_ids: z.array(z.number().int().positive()),
    application: BadgeApplicationSchema.nullable().openapi({
      description: 'The application, when one is open or `badge_context` created it.',
    }),
  })
  .openapi('Vibes');

/** TRX-070: keyword match of the bio against `vibe_tags.aliases`; no vendor. */
export const VibeSuggestionsSchema = z
  .object({ vibe_tag_ids: z.array(z.number().int().positive()) })
  .openapi('VibeSuggestions');

export const BadgeSubmittedSchema = z
  .object({ application: BadgeApplicationSchema })
  .openapi('BadgeSubmitted');

export const BadgeRefundSchema = z
  .object({
    state: z.enum(['none', 'pending', 'succeeded', 'failed']),
    provider: z.string().nullable(),
    apple_guidance: z.boolean().openapi({
      description: 'True when the refund must be asked of Apple (store purchase).',
    }),
  })
  .openapi('BadgeRefund');

/** `GET /v1/badge/status` (B10). */
export const BadgeStatusViewSchema = z
  .object({
    status: BadgeStatusSchema,
    fix_step: BadgeStepSchema.nullable(),
    member_message_key: z.string().nullable(),
    sla_hours: z.number().int().positive(),
    refund: BadgeRefundSchema.nullable(),
    pending_action: PendingActionSummarySchema.nullable().openapi({
      description:
        'After approval, the action the app was stopped at (open_profile, open_chat and the other client kinds), delivered once: this read completes it, and the app performs it (TRX-229). A Like or Somewhat is replayed by the server instead.',
    }),
  })
  .openapi('BadgeStatusView');

/** `GET /v1/me/verification` (PM4). */
export const MyVerificationSchema = z
  .object({
    phone: z.object({ masked: z.string(), verified_at: z.iso.datetime().nullable() }).nullable(),
    face_check: z
      .object({ result: z.enum(['pass', 'fail', 'review']), checked_at: z.iso.datetime() })
      .nullable(),
    template_held: z.object({ held: z.boolean(), since: z.iso.datetime().nullable() }),
    verified_since: z.iso.datetime().nullable(),
    carrier: z
      .object({ result: z.string(), checked_at: z.iso.datetime() })
      .nullable()
      .optional()
      .openapi({ description: 'Present only while `verification.carrier_check` is on.' }),
  })
  .openapi('MyVerification');

// ---- Admin (`/admin/v1`, `badges.review`). Defined here; registered by MOD-06-API-07. ----

export const BadgeQueueQuerySchema = z
  .object({
    ...listQuerySchema(['sla_due_at', 'submitted_at'], 'sla_due_at').shape,
    status: z.enum(['submitted', 'in_review']).optional(),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    overdue: z.enum(['true', 'false']).optional(),
    claimed: z.enum(['true', 'false']).optional(),
  })
  .openapi('BadgeQueueQuery');

export const BadgeQueueItemSchema = z
  .object({
    id: z.uuid(),
    member_id: z.uuid(),
    status: BadgeStatusSchema,
    country: z.string().nullable(),
    submitted_at: z.iso.datetime(),
    sla_due_at: z.iso.datetime().nullable(),
    claimed_by: z.uuid().nullable(),
    auto_decided: z.boolean(),
    /** MOD-06-API-07: the `badge_review` case, which claim and the QA verdict act on. */
    case_id: z.uuid(),
  })
  .openapi('BadgeQueueItem');

export const BadgeQueuePageSchema = cursorPage(BadgeQueueItemSchema).openapi('BadgeQueuePage');

export const BadgeDecisionSchema = z
  .object({
    decision: z.enum(['approve', 'needs_fix', 'not_approved']),
    fix_step: BadgeStepSchema.optional(),
    reason_code: z
      .string()
      .regex(/^[a-z_]{3,40}$/)
      .optional(),
    member_message_key: z.string().max(120).optional(),
    note: z.string().max(2000).optional(),
    is_fraud: z.boolean().optional(),
    /**
     * MOD-06-API-07, rule 16: with `not_approved` and `is_fraud`, ask for a ban through A11's
     * approval (`member.ban`) after the decision commits. Asked only when the decider holds
     * `users.ban` (with re-auth); the answer's `ban_requested` says whether it was.
     */
    also_ban: z.boolean().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('BadgeDecision');

export const BadgeQaVerdictSchema = z
  .object({ verdict: z.enum(['agree', 'disagree']), reason: AdminReasonSchema.optional() })
  .strict()
  .openapi('BadgeQaVerdict');

export const BadgeQaVerdictRecordedSchema = z
  .object({
    case_id: z.uuid(),
    verdict: z.enum(['agree', 'disagree']),
    recorded_at: z.iso.datetime(),
  })
  .openapi('BadgeQaVerdictRecorded');

/** The `badge_review` case of an application (MOD-06-API-07). */
export const BadgeReviewCaseSchema = z
  .object({
    id: z.uuid(),
    status: z.enum(['queued', 'claimed', 'awaiting_member', 'decided', 'closed']),
    sla_due_at: z.iso.datetime(),
    claimed_by: z.uuid().nullable(),
    claimed_at: z.iso.datetime().nullable(),
    decided_at: z.iso.datetime().nullable(),
    decision: z.string().nullable(),
    auto_decided: z.boolean(),
    sampled_for_qa: z.boolean(),
    qa_verdict: z.enum(['agree', 'disagree']).nullable(),
    pending_approval_id: z.uuid().nullable().openapi({
      description: 'The `member.ban` approval an "Also ban" opened (rule 16), else null.',
    }),
  })
  .openapi('BadgeReviewCase');

/** Why "Also ban" asked for nothing (rule 16; GAP-MOD06-13). */
export const BadgeBanCauseSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,48}$/)
  .openapi('BadgeBanCause', {
    description:
      "`permission` or `reauth_required` (the decider does not hold `users.ban` now, with re-auth), `unavailable` (no `member.ban` executor yet, GAP-MOD06-13), or the approval engine's problem code.",
  });

export const BadgeReviewSchema = z
  .object({
    application: BadgeApplicationSchema,
    member_id: z.uuid(),
    auto_decided: z.boolean(),
    risk_score: z.string().nullable(),
    claimed_by: z.uuid().nullable(),
    checks: z.array(
      z.object({
        kind: z.enum(['email', 'phone', 'liveness', 'face_match', 'carrier', 'manual_review']),
        result: z.enum(['pending', 'pass', 'fail', 'review', 'expired']),
        score: z.string().nullable(),
        /** MOD-06-API-07: the vendor's reason codes; never a vendor reference. */
        reason_codes: z.array(z.string()),
        created_at: z.iso.datetime(),
      }),
    ),
    // MOD-06-API-07 (GAP-MOD06-07, [ADM A12] review screen). PII masked; never a liveness video,
    // a vendor session id or face template content (rule 19).
    case: BadgeReviewCaseSchema.nullable(),
    member: z.object({
      nickname: z.string().nullable(),
      age: z.number().int().nonnegative().nullable(),
      country: z.string().nullable(),
      phone: z
        .object({
          masked: z.string(),
          country: z.string(),
          number_type: z.string(),
          verified_at: z.iso.datetime().nullable(),
        })
        .nullable(),
    }),
    decision: z.object({
      fix_step: BadgeStepSchema.nullable(),
      reason_code: z.string().nullable(),
      member_message_key: z.string().nullable(),
      note: z.string().nullable(),
      is_fraud: z.boolean(),
      reviewer_admin_id: z.uuid().nullable(),
      decided_at: z.iso.datetime().nullable(),
      refund_id: z.uuid().nullable(),
    }),
    payment: z
      .object({
        transaction_id: z.uuid(),
        status: z.string().nullable().openapi({
          description: "The transaction's status; null when no such transaction exists.",
        }),
        provider: z.string().nullable(),
      })
      .nullable(),
    liveness: z.array(
      z.object({
        attempt_no: z.number().int().min(1),
        status: z.enum(['pending', 'pass', 'fail', 'review', 'expired']),
        sent_to_manual_review: z.boolean(),
        video_deleted: z.boolean(),
        created_at: z.iso.datetime(),
        completed_at: z.iso.datetime().nullable(),
      }),
    ),
    consent: z
      .object({ version: z.string(), granted_at: z.iso.datetime() })
      .nullable()
      .openapi({ description: 'The latest biometric consent the member granted.' }),
    pending_action: PendingActionSummarySchema.nullable(),
    /** Decide only, when `also_ban` was sent (rule 16). */
    ban_requested: z.boolean().optional(),
    ban_cause: BadgeBanCauseSchema.nullable().optional(),
    ban_approval_id: z.uuid().nullable().optional(),
  })
  .openapi('BadgeReview');
