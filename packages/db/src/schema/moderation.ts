import { sql } from 'drizzle-orm';
import {
  boolean,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { actorKind } from './admin';
import { isoCountry, TIMESTAMPTZ } from './types';

// Moderation and member administration (MOD-05-DB-01; plan §3.1, [DD §9], [TR §16.1]). Constraints,
// indexes, foreign keys, triggers and row-level security are owned by the SQL migrations; models
// carry only what queries need: names, types, nullability, defaults. Value lists below mirror the
// enums and CHECKs of migration 0001. What the database enforces and the models do not state:
//
// * `uq_restriction_live`: one row per member and kind while `lifted_at` is null.
// * a suspension has `ends_at` or a `reason_code` starting `permanent`; a ban has no `ends_at`;
//   `ends_at` is after `starts_at`; `ck_restr_scope` keeps `scope` within RESTRICTION_SCOPES and
//   not empty.
// * `ck_appeal_target`: an appeal names exactly one of `restriction_id` and
//   `moderation_action_id`, each UNIQUE; `ck_appeal_decision`: upheld and overturned appeals carry
//   `member_message_key` and `decision_note`.
// * `moderation_actions` is append-only (`trg_mod_actions_immutable` refuses UPDATE and DELETE).
// * `uq_reverify_open`: one open re-verification request per member.

/** `case_kind_t` [SQL]: the queue a moderation case belongs to. */
export const CASE_KINDS = [
  'report',
  'badge_review',
  'media_review',
  'face_mismatch_review',
  'group_review',
  'appeal',
  'restriction_review',
  'safety_escalation',
  'abuse_rule_hit',
  'payment_risk',
] as const;
export const caseKind = pgEnum('case_kind_t', CASE_KINDS);
export type CaseKind = (typeof CASE_KINDS)[number];

/** `case_status_t` [SQL] (`awaiting_member`, v3.4 A23). */
export const CASE_STATUSES = ['queued', 'claimed', 'awaiting_member', 'decided', 'closed'] as const;
export const caseStatus = pgEnum('case_status_t', CASE_STATUSES);
export type CaseStatus = (typeof CASE_STATUSES)[number];

/** `moderation_action_t` [SQL]: every sanction and decision of the ledger. */
export const MODERATION_ACTIONS = [
  'warn',
  'hide_content',
  'remove_content',
  'approve_media',
  'reject_media',
  'restrict',
  'lift_restriction',
  'suspend',
  'unsuspend',
  'ban',
  'unban',
  'approve_badge',
  'badge_needs_fix',
  'reject_badge',
  'approve_group',
  'remove_group',
  'dismiss',
  'escalate',
  'refund',
  'credit_days',
  'request_age_check',
] as const;
export const moderationAction = pgEnum('moderation_action_t', MODERATION_ACTIONS);
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

/** `restriction_kind_t` [SQL]: AS1 restricted, H6 suspended, banned. */
export const RESTRICTION_KINDS = ['restricted', 'suspended', 'banned'] as const;
export const restrictionKind = pgEnum('restriction_kind_t', RESTRICTION_KINDS);
export type RestrictionKind = (typeof RESTRICTION_KINDS)[number];

/** `appeal_status_t` [SQL]. */
export const APPEAL_STATUSES = ['submitted', 'in_review', 'upheld', 'overturned', 'withdrawn'] as const;
export const appealStatus = pgEnum('appeal_status_t', APPEAL_STATUSES);
export type AppealStatus = (typeof APPEAL_STATUSES)[number];

/** `ck_restr_scope` (v3.4 A39): what a restriction limits; the column default is all five. */
export const RESTRICTION_SCOPES = [
  'new_conversations',
  'direct_specs',
  'group_posts',
  'discovery',
  'spotlight',
] as const;
export type RestrictionScope = (typeof RESTRICTION_SCOPES)[number];

/** `account_restrictions.source` CHECK. */
export const RESTRICTION_SOURCES = [
  'rules_engine',
  'moderator',
  'money_reports',
  'chargeback',
] as const;
export type RestrictionSource = (typeof RESTRICTION_SOURCES)[number];

/** `moderation_cases.qa_verdict` CHECK (v3.4 A26). */
export const CASE_QA_VERDICTS = ['agree', 'disagree'] as const;
export type CaseQaVerdict = (typeof CASE_QA_VERDICTS)[number];

/** `reverification_requests.status` CHECK. */
export const REVERIFICATION_STATUSES = ['open', 'completed', 'cancelled'] as const;
export type ReverificationStatus = (typeof REVERIFICATION_STATUSES)[number];

/**
 * `moderation_cases.priority` CHECK (`BETWEEN 1 AND 5`). Higher is more urgent: one direction for
 * cases and tickets (v3.4 B33, OD-27), so queues sort `priority DESC` (`idx_cases_queue`). An
 * escalated case goes back at `highest` (TRX-280).
 */
export const CASE_PRIORITY = { lowest: 1, highest: 5 } as const;

const uuidV7 = sql`uuid_v7()`;

/**
 * One queue for every human decision (reports, badge and media reviews, appeals, restriction
 * reviews, safety escalations, abuse rule hits, payment risk). One case per kind and source row
 * (UNIQUE). A claimed case has `claimed_by`; a decided one has `decided_at` and `decision`.
 * `priority` is `CASE_PRIORITY` (higher is more urgent). PII: personal.
 */
export const moderationCases = pgTable('moderation_cases', {
  id: uuid().primaryKey().default(uuidV7),
  kind: caseKind().notNull(),
  subjectUserId: uuid('subject_user_id'),
  sourceTable: text('source_table').notNull(),
  sourceId: uuid('source_id').notNull(),
  priority: smallint().notNull().default(3),
  country: isoCountry(),
  status: caseStatus().notNull().default('queued'),
  slaDueAt: timestamp('sla_due_at', TIMESTAMPTZ).notNull(),
  claimedBy: uuid('claimed_by'),
  claimedAt: timestamp('claimed_at', TIMESTAMPTZ),
  decidedAt: timestamp('decided_at', TIMESTAMPTZ),
  decision: moderationAction(),
  autoDecided: boolean('auto_decided').notNull().default(false),
  sampledForQa: boolean('sampled_for_qa').notNull().default(false),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  qaVerdict: text('qa_verdict').$type<CaseQaVerdict>(),
  qaBy: uuid('qa_by'),
  qaAt: timestamp('qa_at', TIMESTAMPTZ),
  qaReason: text('qa_reason'),
  qaFollowupCaseId: uuid('qa_followup_case_id'),
  escalatedAt: timestamp('escalated_at', TIMESTAMPTZ),
  assignedBy: uuid('assigned_by'),
  pendingApprovalId: uuid('pending_approval_id'),
});

/**
 * Append-only ledger of every sanction and decision, by the rules engine or a moderator; an admin
 * actor has `admin_id`. `off_ladder_reason` is at most 2000 characters. Retention 7 years.
 * PII: personal.
 */
export const moderationActions = pgTable('moderation_actions', {
  id: uuid().primaryKey().default(uuidV7),
  caseId: uuid('case_id'),
  actorKind: actorKind('actor_kind').notNull(),
  adminId: uuid('admin_id'),
  targetUserId: uuid('target_user_id'),
  targetType: text('target_type').notNull(),
  targetId: uuid('target_id'),
  action: moderationAction().notNull(),
  reasonCode: text('reason_code').notNull(),
  note: text(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  ladderSuggestion: jsonb('ladder_suggestion'),
  offLadderReason: text('off_ladder_reason'),
  macroId: uuid('macro_id'),
  reversesActionId: uuid('reverses_action_id'),
  approvalId: uuid('approval_id'),
});

/**
 * Sanctions: AS1 restricted (limited to `scope`), H6 suspended (temporary or permanent) and
 * banned. One live row per member and kind. Paid days lost are credited back when cleared
 * (`paid_days_credited` ≥ 0). PII: personal.
 */
export const accountRestrictions = pgTable('account_restrictions', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  kind: restrictionKind().notNull(),
  scope: text()
    .array()
    .$type<RestrictionScope[]>()
    .notNull()
    .default(sql`'{new_conversations,direct_specs,group_posts,discovery,spotlight}'::text[]`),
  source: text().$type<RestrictionSource>().notNull(),
  reasonCode: text('reason_code').notNull(),
  memberMessageKey: text('member_message_key'),
  actionId: uuid('action_id'),
  startsAt: timestamp('starts_at', TIMESTAMPTZ).notNull().defaultNow(),
  endsAt: timestamp('ends_at', TIMESTAMPTZ),
  liftedAt: timestamp('lifted_at', TIMESTAMPTZ),
  liftedBy: uuid('lifted_by'),
  paidDaysCredited: smallint('paid_days_credited').notNull().default(0),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/**
 * Member appeals: against a restriction (`restriction_id`) or a warning (`moderation_action_id`),
 * one per decision. `text` is 1–1500 characters (AS1 shows at most `appeals.restricted_text_max`).
 * `public_ref` (A-nnn) comes from a sequence default. PII: personal.
 */
export const appeals = pgTable('appeals', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  restrictionId: uuid('restriction_id'),
  text: text().notNull(),
  status: appealStatus().notNull().default('submitted'),
  caseId: uuid('case_id'),
  decidedBy: uuid('decided_by'),
  decidedAt: timestamp('decided_at', TIMESTAMPTZ),
  decisionNote: text('decision_note'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  publicRef: text('public_ref')
    .notNull()
    .default(sql`('A-'::text || nextval('appeal_ref_seq'::regclass))`),
  memberMessageKey: text('member_message_key'),
  claimedAt: timestamp('claimed_at', TIMESTAMPTZ),
  moderationActionId: uuid('moderation_action_id'),
});

/**
 * "Ask to re-verify" (permission `users.reverify`, AD-13): one open request per member, routed to
 * a new badge application at face check with no charge. `reason_code` matches `^[a-z_]{3,40}$`;
 * `note` is at most 1000 characters; a completed request has `completed_at` and
 * `badge_application_id`, a cancelled one `cancelled_at`. RLS `reverify_own`: a member reads only
 * their own. PII: personal.
 */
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
