import { z } from '@hono/zod-openapi';
import { AbuseRuleKindSchema, AbuseSurfaceSchema } from './abuse-rules';
import { cursorPage } from './pagination';
import { AppLocaleSchema } from './primitives';
import { boundedText } from './text';

/*
 * Trust and safety, member side (MOD-09-API-01a, P-0481; MOD-09 plan §4.1, §4.3 rules 1–12;
 * TRX-274). The value lists mirror the baseline enums and CHECKs in baseline order, under the
 * names `packages/db` uses (MOD-09-DB-01, P-0479); the API's parity test compares them.
 *
 * Rule 1: no member response names or hints at a reporter. Rule 12: no member response says the
 * caller was blocked; a block reaches a member only as `not_found` or a conversation not live.
 * Rule 33: no member schema carries a trust signal.
 */

// ---- Value lists ([SQL]) ---------------------------------------------------------------------

/** `report_subject_t`. */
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
/** `report_context_t` (v3.4 adds `new_sign_in`). */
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
/** `report_status_t`. */
export const REPORT_STATUSES = [
  'open',
  'triaged',
  'in_review',
  'actioned',
  'dismissed',
  'duplicate',
] as const;
/** The `blocks.surface` CHECK. */
export const BLOCK_SURFACES = [
  'chat_actions',
  'spec_profile',
  'dm_thread',
  'call_ended',
  'group',
  'report',
  // H5's Undo of an unblock made on the blocked list (migration 0218, P-0755, TRX-532).
  'blocked_list',
] as const;
/** The `blocks.unblock_via` CHECK. */
export const UNBLOCK_VIA = ['undo_toast', 'blocked_list'] as const;
/** The `report_evidence.kind` CHECK. */
export const REPORT_EVIDENCE_KINDS = [
  'message_snapshot',
  'screenshot',
  'call_metadata',
  'profile_snapshot',
  'media',
  'group_message_snapshot',
] as const;
/** The `age_verification_requests.status` CHECK. */
export const AGE_CHECK_STATUSES = ['open', 'passed', 'failed', 'expired'] as const;
/** The `identity_links.link_type` CHECK. */
export const IDENTITY_LINK_TYPES = ['device', 'phone', 'face', 'payment', 'ip'] as const;
/** The `identity_links.review_status` CHECK. */
export const IDENTITY_LINK_REVIEWS = ['unreviewed', 'confirmed', 'not_duplicate'] as const;
/** The `trust_signals.signal` CHECK. Admin only (rule 33). */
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
] as const;
/** The `admin_macros.domain` CHECK. */
export const MACRO_DOMAINS = ['safety', 'support'] as const;
/** The `decision_reasons.domain` CHECK. */
export const DECISION_REASON_DOMAINS = [
  'sanction',
  'badge_fix',
  'badge_not_approved',
  'media_reject',
  'age_check',
] as const;
/** `case_kind_t` (as `CASE_KINDS` in packages/db). */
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
/** `case_status_t` (v3.4 adds `awaiting_member`). */
export const CASE_STATUSES = ['queued', 'claimed', 'awaiting_member', 'decided', 'closed'] as const;
/** `moderation_action_t` (v3.4 adds `request_age_check`). */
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
/** `restriction_kind_t`. */
export const RESTRICTION_KINDS = ['restricted', 'suspended', 'banned'] as const;
/** `appeal_status_t`. */
export const APPEAL_STATUSES = [
  'submitted',
  'in_review',
  'upheld',
  'overturned',
  'withdrawn',
] as const;
/** The `account_restrictions.scope` CHECK (`ck_restr_scope`). */
export const RESTRICTION_SCOPES = [
  'new_conversations',
  'direct_specs',
  'group_posts',
  'discovery',
  'spotlight',
] as const;

export const ReportSubjectSchema = z.enum(REPORT_SUBJECTS);
export const ReportContextSchema = z.enum(REPORT_CONTEXTS);
export const ReportStatusSchema = z.enum(REPORT_STATUSES);
export const BlockSurfaceSchema = z.enum(BLOCK_SURFACES);
export const AgeCheckStatusSchema = z.enum(AGE_CHECK_STATUSES);

// ---- Bounds ----------------------------------------------------------------------------------

/** `reports.details` (≤ 1,000, [DD §9]). */
export const REPORT_DETAILS_MAX = 1000;
/**
 * Screenshots on one report: the ceiling. The server enforces `reports.screenshots_max` (public,
 * 0..5; P-1008, TRX-784), seeded at this value (GAP-MOD09-08, GAP-MOD09-20).
 */
export const REPORT_SCREENSHOTS_MAX = 5;
/** A `report_reasons.key`. */
export const ReportReasonKeySchema = z.string().regex(/^[a-z_]{2,40}$/);
/** `R-n` [OD-40]. */
export const ReportRefSchema = z.string().regex(/^R-[1-9][0-9]{0,18}$/);

// ---- Reports (H3) ----------------------------------------------------------------------------

/**
 * `POST /v1/reports`. `reported_user_id` is required for a report of a person (`subject_type`
 * `user`, the table CHECK) and names the member the subject belongs to otherwise; the API derives
 * it from the subject when it is left out. `include_messages` defaults to true, as the column.
 */
export const ReportCreateSchema = z
  .strictObject({
    subject_type: ReportSubjectSchema,
    subject_id: z.uuid().optional(),
    reported_user_id: z.uuid().optional(),
    context: ReportContextSchema,
    reason_key: ReportReasonKeySchema,
    details: boundedText({ max: REPORT_DETAILS_MAX, multiline: true }).optional(),
    include_messages: z.boolean().default(true),
    also_block: z.boolean().default(false),
    screenshot_media_ids: z.array(z.uuid()).max(REPORT_SCREENSHOTS_MAX).default([]),
  })
  .superRefine((value, ctx) => {
    if (value.subject_type === 'user' && value.reported_user_id === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['reported_user_id'],
        message: 'Required for a report of a person',
        params: { field_code: 'required' },
      });
    }
    if (value.subject_type !== 'user' && value.subject_id === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['subject_id'],
        message: 'Required unless the subject is a person',
        params: { field_code: 'required' },
      });
    }
    if (new Set(value.screenshot_media_ids).size !== value.screenshot_media_ids.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['screenshot_media_ids'],
        message: 'Each screenshot once',
        params: { field_code: 'invalid_format' },
      });
    }
  })
  .openapi('ReportCreate');
export type ReportCreate = z.infer<typeof ReportCreateSchema>;

/** The H3 step 3 answer: the reference to quote, and the report's status. */
export const ReportCreatedSchema = z
  .object({ public_ref: ReportRefSchema, status: ReportStatusSchema })
  .openapi('ReportCreated');

/** One of the caller's own reports (H2, Safety centre). Names no reported member (rule 1). */
export const MyReportSchema = z
  .object({
    public_ref: ReportRefSchema,
    reason_key: ReportReasonKeySchema,
    /** `report_reasons.label_key`, resolved by the client's i18n catalogue. */
    reason_label_key: z.string(),
    status: ReportStatusSchema,
    created_at: z.iso.datetime(),
    resolved_at: z.iso.datetime().nullable(),
  })
  .openapi('MyReport');
export const MyReportPageSchema = cursorPage(MyReportSchema).openapi('MyReportPage');

// ---- Blocks (H4, H5) -------------------------------------------------------------------------

export const BlockCreateSchema = z
  .strictObject({ blocked_user_id: z.uuid(), surface: BlockSurfaceSchema })
  .openapi('BlockCreate');
export type BlockCreate = z.infer<typeof BlockCreateSchema>;

/** A live block: Undo is offered until `undo_until` (`block.undo_seconds`). */
export const BlockSchema = z
  .object({ id: z.uuid(), undo_until: z.iso.datetime() })
  .openapi('Block');

export const BlockIdParamsSchema = z.object({ id: z.uuid() });

/** One person on H5's blocked list. */
export const BlockedMemberSchema = z
  .object({
    block_id: z.uuid(),
    user_id: z.uuid(),
    nickname: z.string().nullable(),
    /** A signed GET of the main photo's processed rendition; null when there is none (P-0407). */
    photo_url: z.string().nullable(),
    photo_url_expires_at: z.iso.datetime().nullable(),
    blocked_at: z.iso.datetime(),
    /** Unblocking before this time is an Undo (`undo_toast`), after it `blocked_list`. */
    undo_until: z.iso.datetime(),
  })
  .openapi('BlockedMember');
export const BlockedMemberPageSchema = cursorPage(BlockedMemberSchema).openapi('BlockedMemberPage');

// ---- Client abuse-rule pack (GAP-MOD09-12, TRX-035) ------------------------------------------

/**
 * One client-side rule: an active `block_inline` keyword or regex rule. `flag` and
 * `auto_restrict` rules, and velocity and classifier rules, never leave the server.
 */
export const AbuseRulePackRuleSchema = z
  .object({
    key: z.string(),
    kind: AbuseRuleKindSchema.extract(['keyword', 'regex']),
    pattern: z.string(),
    applies_to: z.array(AbuseSurfaceSchema),
    /** Empty: every locale. */
    locales: z.array(AppLocaleSchema),
  })
  .openapi('AbuseRulePackRule');

export const AbuseRulePackSchema = z
  .object({
    /** Changes whenever a rule in the pack changes; the response's `ETag` carries it. */
    version: z.string(),
    rules: z.array(AbuseRulePackRuleSchema),
  })
  .openapi('AbuseRulePack');

// ---- Age check (GAP-MOD09-02, TRX-037) -------------------------------------------------------

/** `POST /v1/me/age-check`: the member's own `evidence` upload, completed. */
export const AgeCheckSubmitSchema = z
  .strictObject({ media_id: z.uuid() })
  .openapi('AgeCheckSubmit');

export const AgeCheckSchema = z
  .object({
    status: AgeCheckStatusSchema,
    due_at: z.iso.datetime().nullable(),
    submitted_at: z.iso.datetime().nullable(),
  })
  .openapi('AgeCheck');
