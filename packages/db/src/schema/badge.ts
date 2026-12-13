import { sql } from 'drizzle-orm';
import {
  boolean,
  integer,
  numeric,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { phoneType } from './identity';
import { TIMESTAMPTZ } from './types';

// Black Badge verification (MOD-06-DB-01, P-0408; MOD-06 plan §3.1). Drizzle models, column for
// column with the baseline, of the tables MOD-06 owns: the application, the paywalled action it
// replays, the check log, the liveness sessions, the deferred carrier checks and the admin's
// re-verification requests. `face_templates` is MOD-04's (profile.ts); `moderation_cases`,
// `admin_users` and `transactions` are referenced by id only. The CHECKs and unique indexes live in
// the migrations; `badge-models.test.ts` proves them.

const uuidV7 = sql`uuid_v7()`;

/** `badge_status_t` [SQL]. */
export const BADGE_STATUSES = [
  'draft',
  'submitted',
  'in_review',
  'needs_fix',
  'approved',
  'not_approved',
  'withdrawn',
] as const;
export const badgeStatus = pgEnum('badge_status_t', BADGE_STATUSES);
export type BadgeStatus = (typeof BADGE_STATUSES)[number];

/** `badge_step_t` [SQL]: the stepper B1–B9 in order. */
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
export const badgeStep = pgEnum('badge_step_t', BADGE_STEPS);
export type BadgeStep = (typeof BADGE_STEPS)[number];

/** `verification_kind_t` [SQL]. */
export const VERIFICATION_KINDS = [
  'email',
  'phone',
  'liveness',
  'face_match',
  'carrier',
  'manual_review',
] as const;
export const verificationKind = pgEnum('verification_kind_t', VERIFICATION_KINDS);
export type VerificationKind = (typeof VERIFICATION_KINDS)[number];

/** `verification_result_t` [SQL]. */
export const VERIFICATION_RESULTS = ['pending', 'pass', 'fail', 'review', 'expired'] as const;
export const verificationResult = pgEnum('verification_result_t', VERIFICATION_RESULTS);
export type VerificationResult = (typeof VERIFICATION_RESULTS)[number];

/** `carrier_result_t` [SQL]. */
export const CARRIER_RESULTS = ['clear', 'hold_72h', 'face_recheck', 'failed'] as const;
export const carrierResult = pgEnum('carrier_result_t', CARRIER_RESULTS);
export type CarrierResult = (typeof CARRIER_RESULTS)[number];

/**
 * Where B0 was entered from (`badge_applications.trigger_surface` CHECK). Migration 0059 adds the
 * last three, MF1, MF6 and PM4 (GAP-MOD06-01, TRX-102).
 */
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
export type BadgeTriggerSurface = (typeof BADGE_TRIGGER_SURFACES)[number];

/** The stepper B0–B11. One open application per member (`uq_badge_open`). */
export const badgeApplications = pgTable('badge_applications', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  status: badgeStatus().notNull().default('draft'),
  stepsDone: badgeStep('steps_done')
    .array()
    .notNull()
    .default(sql`'{}'::badge_step_t[]`),
  currentStep: badgeStep('current_step').notNull().default('phone'),
  triggerSurface: text('trigger_surface').$type<BadgeTriggerSurface>(),
  /** The paid `black_badge` transaction; required once submitted (pay before review). */
  paymentTransactionId: uuid('payment_transaction_id'),
  autoDecided: boolean('auto_decided').notNull().default(false),
  riskScore: numeric('risk_score', { precision: 5, scale: 4 }),
  fixStep: badgeStep('fix_step'),
  decisionReason: text('decision_reason'),
  isFraud: boolean('is_fraud').notNull().default(false),
  reviewerAdminId: uuid('reviewer_admin_id'),
  startedAt: timestamp('started_at', TIMESTAMPTZ).notNull().defaultNow(),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  slaDueAt: timestamp('sla_due_at', TIMESTAMPTZ),
  reminderSentAt: timestamp('reminder_sent_at', TIMESTAMPTZ),
  decidedAt: timestamp('decided_at', TIMESTAMPTZ),
  refundId: uuid('refund_id'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  decisionReasonCode: text('decision_reason_code'),
  memberMessageKey: text('member_message_key'),
  decisionNote: text('decision_note'),
});

/** `pending_actions.kind` CHECK. */
export const PENDING_ACTION_KINDS = [
  'like',
  'somewhat',
  'open_profile',
  'open_chat',
  'keep_talking',
  'direct_spec',
  'go_international',
] as const;
export type PendingActionKind = (typeof PENDING_ACTION_KINDS)[number];
/** `pending_actions.gate` CHECK. */
export const PENDING_ACTION_GATES = ['black_badge', 'premium', 'gold'] as const;
export type PendingActionGate = (typeof PENDING_ACTION_GATES)[number];

/** The action a paywall interrupted, replayed once on approval or purchase; one open per gate. */
export const pendingActions = pgTable('pending_actions', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  kind: text().$type<PendingActionKind>().notNull(),
  targetUserId: uuid('target_user_id'),
  targetRef: uuid('target_ref'),
  gate: text().$type<PendingActionGate>().notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  completedAt: timestamp('completed_at', TIMESTAMPTZ),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ)
    .notNull()
    .default(sql`now() + interval '30 days'`),
});

/** Every check's outcome (no raw biometrics: vendor references and scores only). */
export const verificationRecords = pgTable('verification_records', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  kind: verificationKind().notNull(),
  vendor: text().notNull(),
  vendorRef: text('vendor_ref'),
  attemptNo: smallint('attempt_no').notNull().default(1),
  result: verificationResult().notNull(),
  score: numeric({ precision: 6, scale: 4 }),
  reasonCodes: text('reason_codes')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  badgeApplicationId: uuid('badge_application_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ),
});

/** B5 face check sessions: 3 tries, then manual review; the video goes within 30 days. */
export const livenessSessions = pgTable('liveness_sessions', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  vendor: text().notNull(),
  vendorSessionId: text('vendor_session_id').notNull(),
  attemptNo: smallint('attempt_no').notNull(),
  status: verificationResult().notNull().default('pending'),
  sentToManualReview: boolean('sent_to_manual_review').notNull().default(false),
  videoDeletedAt: timestamp('video_deleted_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  completedAt: timestamp('completed_at', TIMESTAMPTZ),
  /** Migration 0059 (GAP-MOD06-03, TRX-102): tries are counted per application. */
  badgeApplicationId: uuid('badge_application_id'),
});

/** `carrier_checks.trigger` CHECK. */
export const CARRIER_CHECK_TRIGGERS = [
  'gold_upgrade',
  'recheck_90d',
  'new_device',
  'manual',
] as const;
export type CarrierCheckTrigger = (typeof CARRIER_CHECK_TRIGGERS)[number];

/** GD1 live phone checks for Gold; deferred until after launch (GAP-MOD06-10, MOD-06-API-09). */
export const carrierChecks = pgTable('carrier_checks', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  phoneNumberId: uuid('phone_number_id').notNull(),
  vendor: text().notNull(),
  trigger: text().$type<CarrierCheckTrigger>().notNull(),
  simSwapAt: timestamp('sim_swap_at', TIMESTAMPTZ),
  lineAgeDays: integer('line_age_days'),
  numberType: phoneType('number_type'),
  isRoaming: boolean('is_roaming'),
  result: carrierResult().notNull(),
  holdUntil: timestamp('hold_until', TIMESTAMPTZ),
  nextCheckDueAt: timestamp('next_check_due_at', TIMESTAMPTZ).notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** `reverification_requests.status` CHECK. */
export const REVERIFICATION_STATUSES = ['open', 'completed', 'cancelled'] as const;
export type ReverificationStatus = (typeof REVERIFICATION_STATUSES)[number];

/** An admin's forced re-verification (A11, AD-13); one open per member (`uq_reverify_open`). */
export const reverificationRequests = pgTable('reverification_requests', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  requestedBy: uuid('requested_by').notNull(),
  reasonCode: text('reason_code').notNull(),
  note: text(),
  caseId: uuid('case_id'),
  badgeApplicationId: uuid('badge_application_id'),
  status: text().$type<ReverificationStatus>().notNull().default('open'),
  dueAt: timestamp('due_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  completedAt: timestamp('completed_at', TIMESTAMPTZ),
  cancelledAt: timestamp('cancelled_at', TIMESTAMPTZ),
});
