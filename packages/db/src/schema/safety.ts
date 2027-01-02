import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { caseKind, moderationAction } from './moderation';
import type { AppLocale } from './notifications';
import { appLocale, inet, isoCountry, sha256Hash, TIMESTAMPTZ } from './types';

// Trust and safety (MOD-09-DB-01, P-0479; plan §3.1, [DD §9], [DD §13B]). Constraints, indexes,
// foreign keys, triggers, grants and row-level security are owned by the SQL migrations; models
// carry only what queries need: names, types, nullability, defaults. Value lists mirror the enums
// and CHECKs of migration 0001. What the database enforces and the models do not state:
//
// * `reports`: `details` at most 1,000 characters; `severity` 1–5; a reporter is never the reported
//   member; a `user` report names the reported member; `ck_reports_duplicate`: status `duplicate`
//   exactly when `duplicate_of` is set. `public_ref` is `R-n` from `report_public_ref_seq`.
// * `report_evidence` and `appeal_evidence` (migration 0097, TRX-273): the member API only adds
//   rows, to its own report or appeal (RLS; an appeal's screenshot is the member's own upload) and
//   reads none back, so it inserts an app-made id (`uuid_v7`) without RETURNING. No role updates a
//   row (trigger), but the worker's freeze of its file (`frozen_*`, P-1063, migration 0316) and,
//   once frozen, the purge's null `media_id`. Snapshot kinds carry `snapshot`.
// * `age_verification_requests`: one open request per member (`uq_age_check_open`); `decided_at`
//   is set exactly when the status is no longer `open`.
// * `abuse_rules`: `key` matches `^[a-z0-9_.]{3,80}$`; keyword and regex rules have a `pattern`;
//   `applies_to` within ABUSE_RULE_SURFACES; `name` at most 80 characters.
// * `identity_links`: `user_id < linked_user_id`, one row per pair and link type.
// * `admin_macros`: a safety macro has `decision` and `reason_code`; a support macro has `body`
//   (an object with `en`); one name per domain.
// * `decision_reasons`: a sanction reason has a `category`; a permanent one's code starts
//   `permanent`.
// * `blocks`: one active block per pair (`uq_blocks_active`); `unblocked_at` and `unblock_via` are
//   set together; members read, add and end their own blocks (RLS).

const uuidV7 = sql`uuid_v7()`;

/** `report_subject_t` [SQL]: what a report is about. */
export const REPORT_SUBJECTS = [
  'user',
  'message',
  'group',
  'group_message',
  'media',
  'call',
  'meetup',
  'dm_request',
] as const;
export type ReportSubject = (typeof REPORT_SUBJECTS)[number];
export const reportSubject = pgEnum('report_subject_t', REPORT_SUBJECTS);

/** `report_context_t` [SQL]: where in the app the report was made. */
export const REPORT_CONTEXTS = [
  'chat_actions',
  'spec_profile',
  'call',
  'call_feedback',
  'cancel_plan',
  'group_info',
  'dm_thread',
  'meetup_after',
  'safety_centre',
  'block_sheet',
  'delete_account',
  'new_sign_in',
] as const;
export type ReportContext = (typeof REPORT_CONTEXTS)[number];
export const reportContext = pgEnum('report_context_t', REPORT_CONTEXTS);

/** `report_status_t` [SQL]. */
export const REPORT_STATUSES = [
  'open',
  'triaged',
  'in_review',
  'actioned',
  'dismissed',
  'duplicate',
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const reportStatus = pgEnum('report_status_t', REPORT_STATUSES);

/** `rule_kind_t` [SQL]. */
export const RULE_KINDS = ['keyword', 'regex', 'velocity', 'classifier'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
export const ruleKind = pgEnum('rule_kind_t', RULE_KINDS);

/** `rule_action_t` [SQL]. */
export const RULE_ACTIONS = ['block_inline', 'warn_receiver', 'flag', 'auto_restrict'] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number];
export const ruleAction = pgEnum('rule_action_t', RULE_ACTIONS);

/** `report_evidence.kind` (CHECK). */
export const REPORT_EVIDENCE_KINDS = [
  'message_snapshot',
  'screenshot',
  'call_metadata',
  'profile_snapshot',
  'media',
  'group_message_snapshot',
] as const;
export type ReportEvidenceKind = (typeof REPORT_EVIDENCE_KINDS)[number];

/** `age_verification_requests.status` (CHECK). */
export const AGE_CHECK_STATUSES = ['open', 'passed', 'failed', 'expired'] as const;
export type AgeCheckStatus = (typeof AGE_CHECK_STATUSES)[number];

/** `abuse_rules.applies_to` (CHECK): the surfaces a rule can run on. */
export const ABUSE_RULE_SURFACES = [
  'nickname',
  'first_name',
  'bio',
  'job_title',
  'message_early',
  'message',
  'group_name',
  'group_rule',
  'dm_note',
  'prompt_text',
  'status_note',
  'report',
  'email',
] as const;
export type AbuseRuleSurface = (typeof ABUSE_RULE_SURFACES)[number];

/** `identity_links.link_type` (CHECK). */
export const IDENTITY_LINK_TYPES = ['device', 'phone', 'face', 'payment', 'ip'] as const;
export type IdentityLinkType = (typeof IDENTITY_LINK_TYPES)[number];

/** `identity_links.review_status` (CHECK). */
export const IDENTITY_LINK_REVIEWS = ['unreviewed', 'confirmed', 'not_duplicate'] as const;
export type IdentityLinkReview = (typeof IDENTITY_LINK_REVIEWS)[number];

/** `trust_signals.signal` (CHECK). */
export const TRUST_SIGNALS = [
  'no_show',
  'didnt_feel_right',
  'money_report',
  'scam_report',
  'carrier_clear',
  'sim_swap',
  'verified',
  'long_tenure',
  'blocked_by_many',
  /** P-1467 (migration 0384): a new face check's face is like a banned account's kept face. */
  'banned_face_match',
] as const;
export type TrustSignal = (typeof TRUST_SIGNALS)[number];

/** `admin_macros.domain` (CHECK). */
export const MACRO_DOMAINS = ['safety', 'support'] as const;
export type MacroDomain = (typeof MACRO_DOMAINS)[number];

/** `decision_reasons.domain` (CHECK). */
export const DECISION_REASON_DOMAINS = [
  'sanction',
  'badge_fix',
  'badge_not_approved',
  'media_reject',
  'age_check',
] as const;
export type DecisionReasonDomain = (typeof DECISION_REASON_DOMAINS)[number];

/** `blocks.surface` (CHECK): where the block was made; `blocked_list` added by 0218 (P-0755). */
export const BLOCK_SURFACES = [
  'chat_actions',
  'spec_profile',
  'dm_thread',
  'call_ended',
  'group',
  'report',
  'blocked_list',
] as const;
export type BlockSurface = (typeof BLOCK_SURFACES)[number];

/** `blocks.unblock_via` (CHECK). */
export const UNBLOCK_VIA = ['undo_toast', 'blocked_list'] as const;
export type UnblockVia = (typeof UNBLOCK_VIA)[number];

/** A member's report. Retention 12 months after resolution. PII: personal. */
export const reports = pgTable('reports', {
  id: uuid().primaryKey().default(uuidV7),
  publicRef: text('public_ref')
    .notNull()
    .default(sql`('R-' || nextval('report_public_ref_seq'))`),
  reporterId: uuid('reporter_id'),
  reportedUserId: uuid('reported_user_id'),
  subjectType: reportSubject('subject_type').notNull(),
  subjectId: uuid('subject_id'),
  context: reportContext().notNull(),
  reasonKey: text('reason_key').notNull(),
  details: text(),
  includeMessages: boolean('include_messages').notNull().default(true),
  alsoBlocked: boolean('also_blocked').notNull().default(false),
  status: reportStatus().notNull().default('open'),
  severity: smallint().notNull(),
  slaDueAt: timestamp('sla_due_at', TIMESTAMPTZ).notNull(),
  caseId: uuid('case_id'),
  resolutionCode: text('resolution_code'),
  resolvedAt: timestamp('resolved_at', TIMESTAMPTZ),
  reporterNotifiedAt: timestamp('reporter_notified_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  duplicateOf: uuid('duplicate_of'),
});

/** `report_evidence.frozen_state` and `appeal_evidence.frozen_state` (CHECK, migration 0316). */
export const EVIDENCE_FROZEN_STATES = ['copied', 'source_missing'] as const;
export type EvidenceFrozenState = (typeof EVIDENCE_FROZEN_STATES)[number];

/**
 * The frozen copy of an evidence row's file (P-1063, TRX-839, migration 0316): written by
 * `evidence.freeze` into `originals` under `e/frozen/…`; the only columns a row's update may change.
 */
const frozenCopyColumns = () => ({
  frozenKey: text('frozen_key'),
  frozenMime: text('frozen_mime'),
  frozenAt: timestamp('frozen_at', TIMESTAMPTZ),
  frozenState: text('frozen_state').$type<EvidenceFrozenState>(),
});

/** Frozen copies of a report's evidence. Retention 12 months. PII: personal. */
export const reportEvidence = pgTable('report_evidence', {
  id: uuid().primaryKey().default(uuidV7),
  reportId: uuid('report_id').notNull(),
  kind: text().$type<ReportEvidenceKind>().notNull(),
  conversationId: uuid('conversation_id'),
  messageId: uuid('message_id'),
  mediaId: uuid('media_id'),
  snapshot: jsonb(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  ...frozenCopyColumns(),
});

/** Admins told when a case is decided. */
export const moderationCaseWatchers = pgTable(
  'moderation_case_watchers',
  {
    caseId: uuid('case_id').notNull(),
    adminId: uuid('admin_id').notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.caseId, t.adminId] })],
);

/** Screenshots sent with an appeal; `caption` at most 200 characters. PII: personal. */
export const appealEvidence = pgTable('appeal_evidence', {
  id: uuid().primaryKey().default(uuidV7),
  appealId: uuid('appeal_id').notNull(),
  mediaId: uuid('media_id').notNull(),
  caption: text(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  ...frozenCopyColumns(),
});

/**
 * "Ask for age check" ([OD-33]); `media_id` and `submitted_at` from migration 0097,
 * `member_message_key` from 0102. PII: sensitive.
 */
export const ageVerificationRequests = pgTable('age_verification_requests', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  caseId: uuid('case_id'),
  status: text().$type<AgeCheckStatus>().notNull().default('open'),
  requestedBy: uuid('requested_by'),
  dueAt: timestamp('due_at', TIMESTAMPTZ),
  decidedAt: timestamp('decided_at', TIMESTAMPTZ),
  decidedBy: uuid('decided_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  mediaId: uuid('media_id'),
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  memberMessageKey: text('member_message_key'),
});

/** The abuse-rule catalogue (A17). */
export const abuseRules = pgTable('abuse_rules', {
  id: uuid().primaryKey().default(uuidV7),
  key: text().notNull(),
  kind: ruleKind().notNull(),
  pattern: text(),
  appliesTo: text('applies_to').$type<AbuseRuleSurface>().array().notNull(),
  action: ruleAction().notNull(),
  threshold: jsonb().notNull().default({}),
  isActive: boolean('is_active').notNull().default(true),
  version: integer().notNull().default(1),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  name: text().notNull().default(''),
  /** `app_locale[]`; empty means every locale. */
  locales: appLocale().$type<AppLocale>().array().notNull().default([]),
});

/** One rule hit; never the matched text. Retention 12 months. PII: personal. */
export const abuseRuleHits = pgTable('abuse_rule_hits', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  ruleId: uuid('rule_id').notNull(),
  userId: uuid('user_id'),
  surface: text().notNull(),
  subjectRef: uuid('subject_ref'),
  actionTaken: ruleAction('action_taken').notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  /** 0214 (P-0680): when `abuse.auto_restrict` took an `auto_restrict` hit; NULL while it waits. */
  restrictionHandledAt: timestamp('restriction_handled_at', TIMESTAMPTZ),
  /** 0214 (P-0680): the restriction it made or joined; NULL when skipped. */
  restrictionId: uuid('restriction_id'),
});

/** Device reputation; `risk_score` 0–1. PII: personal. */
export const riskDevices = pgTable('risk_devices', {
  fingerprintHash: sha256Hash('fingerprint_hash').primaryKey(),
  riskScore: numeric('risk_score').notNull().default('0'),
  linkedUsers: integer('linked_users').notNull().default(0),
  bannedAt: timestamp('banned_at', TIMESTAMPTZ),
  banReason: text('ban_reason'),
  firstSeenAt: timestamp('first_seen_at', TIMESTAMPTZ).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', TIMESTAMPTZ).notNull().defaultNow(),
  riskReasons: text('risk_reasons').array().notNull().default([]),
  bannedBy: uuid('banned_by'),
  banApprovalId: uuid('ban_approval_id'),
});

/** IP reputation cache; `risk_score` 0–1. Retention 90 days. PII: personal. */
export const riskIps = pgTable('risk_ips', {
  ip: inet().primaryKey(),
  asn: integer(),
  isVpn: boolean('is_vpn'),
  isHosting: boolean('is_hosting'),
  riskScore: numeric('risk_score').notNull().default('0'),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  asOrg: text('as_org'),
  country: isoCountry(),
});

/** Related accounts; `confidence` 0–1. PII: personal. */
export const identityLinks = pgTable('identity_links', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  linkedUserId: uuid('linked_user_id').notNull(),
  linkType: text('link_type').$type<IdentityLinkType>().notNull(),
  confidence: numeric().notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  reviewStatus: text('review_status').$type<IdentityLinkReview>().notNull().default('unreviewed'),
  reviewedBy: uuid('reviewed_by'),
  reviewedAt: timestamp('reviewed_at', TIMESTAMPTZ),
});

/** Internal trust inputs. PII: personal. */
export const trustSignals = pgTable('trust_signals', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  userId: uuid('user_id').notNull(),
  signal: text().$type<TrustSignal>().notNull(),
  weight: real().notNull(),
  sourceRef: uuid('source_ref'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

/** Console presets ([DD §13B.2]); MOD-09 uses `domain = 'safety'`. */
export const adminMacros = pgTable('admin_macros', {
  id: uuid().primaryKey().default(uuidV7),
  domain: text().$type<MacroDomain>().notNull(),
  name: text().notNull(),
  caseKinds: caseKind('case_kinds').array().notNull().default([]),
  decision: moderationAction(),
  reasonCode: text('reason_code'),
  memberMessageKey: text('member_message_key'),
  body: jsonb(),
  isActive: boolean('is_active').notNull().default(true),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  durationHours: integer('duration_hours'),
  restrictionScope: text('restriction_scope').array(),
  noteTemplate: text('note_template'),
  topicKey: text('topic_key'),
});

/** Reason codes for sanctions, badge and media decisions ([DD §13B.1]). */
export const decisionReasons = pgTable(
  'decision_reasons',
  {
    domain: text().$type<DecisionReasonDomain>().notNull(),
    code: text().notNull(),
    category: text(),
    labelKey: text('label_key').notNull(),
    memberMessageKey: text('member_message_key'),
    isPermanent: boolean('is_permanent').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    sort: smallint().notNull().default(0),
    /** 0386 (P-1483, TRX-1258): the text a warning under this reason shows the member. */
    memberWarningKey: text('member_warning_key'),
  },
  (t) => [primaryKey({ columns: [t.domain, t.code] })],
);

/** A member's block of another; Undo until `undo_until` (TRX-004). PII: personal. */
export const blocks = pgTable('blocks', {
  id: uuid().primaryKey().default(uuidV7),
  blockerId: uuid('blocker_id').notNull(),
  blockedId: uuid('blocked_id').notNull(),
  surface: text().$type<BlockSurface>().notNull(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  undoUntil: timestamp('undo_until', TIMESTAMPTZ)
    .notNull()
    .default(sql`(now() + '00:00:06'::interval)`),
  unblockedAt: timestamp('unblocked_at', TIMESTAMPTZ),
  unblockVia: text('unblock_via').$type<UnblockVia>(),
  /** When `finalize_block()` applied the block's irreversible effects (migration 0106, P-0497). */
  finalizedAt: timestamp('finalized_at', TIMESTAMPTZ),
});
