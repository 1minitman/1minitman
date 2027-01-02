import { z } from '@hono/zod-openapi';
import {
  AbuseRuleActionSchema,
  AbuseRuleKindSchema,
  AbuseSurfaceSchema,
  VelocityThresholdSchema,
} from './abuse-rules';
import { AdminReasonSchema } from './admin';
import { DISPUTE_STATUSES } from './dispute-status';
import { ReasonCodeSchema } from './admin-moderation';
import { CursorQuerySchema, cursorPage, directedListQuerySchema } from './pagination';
import { AppLocaleSchema, IsoCountrySchema } from './primitives';
import {
  AGE_CHECK_STATUSES,
  APPEAL_STATUSES,
  BLOCK_SURFACES,
  CASE_KINDS,
  CASE_STATUSES,
  IDENTITY_LINK_REVIEWS,
  IDENTITY_LINK_TYPES,
  MACRO_DOMAINS,
  MODERATION_ACTIONS,
  REPORT_EVIDENCE_KINDS,
  RESTRICTION_KINDS,
  RESTRICTION_SCOPES,
  ReportContextSchema,
  ReportReasonKeySchema,
  ReportRefSchema,
  ReportStatusSchema,
  ReportSubjectSchema,
} from './safety';
import { LadderStepSchema, SANCTION_CATEGORIES } from './sanctions-ladder';
import { boundedText } from './text';

/*
 * Trust and safety on `/admin/v1` (MOD-09-API-01b, P-0483; MOD-09 plan §4.1, §4.3 rules 13–33;
 * [ADM A14], [ADM A16], [ADM A17]; TRX-026, TRX-276). No schema here carries live message text:
 * evidence is the frozen `report_evidence` copy only (rule 16).
 */

export const CaseKindSchema = z.enum(CASE_KINDS);
export const CaseStatusSchema = z.enum(CASE_STATUSES);
export const ModerationActionSchema = z.enum(MODERATION_ACTIONS);
export const AppealStatusSchema = z.enum(APPEAL_STATUSES);
const PrioritySchema = z.number().int().min(1).max(5);
const IdParams = z.object({ id: z.uuid() });
export const AdminSafetyIdParamsSchema = IdParams;
/** A `member_message_key`: an i18n key such as `sanction.harassment`. */
export const MemberMessageKeySchema = z.string().regex(/^[a-z][a-z0-9_.]{2,99}$/);
const NoteSchema = boundedText({ max: 2000, multiline: true });

const MemberRefSchema = z.object({
  user_id: z.uuid().nullable(),
  nickname: z.string().nullable(),
  country: z.string().nullable(),
  /** The member was erased; frozen evidence stays for 12 months (rule 4). */
  erased: z.boolean(),
});
const AdminRefSchema = z.object({ admin_id: z.uuid(), display_name: z.string() });

// ---- Cases (A14) -----------------------------------------------------------------------------

export const AdminCaseSchema = z
  .object({
    id: z.uuid(),
    kind: CaseKindSchema,
    status: CaseStatusSchema,
    priority: PrioritySchema,
    country: z.string().nullable(),
    sla_due_at: z.iso.datetime(),
    overdue: z.boolean(),
    subject: MemberRefSchema,
    source_table: z.string(),
    source_id: z.uuid(),
    /** A report case: its reference and reason; null for other kinds. */
    report: z
      .object({
        public_ref: ReportRefSchema,
        reason_key: ReportReasonKeySchema,
        severity: PrioritySchema,
      })
      .nullable(),
    /**
     * A chargeback review case (`payment_risk`, source `disputes`; MOD-10 rule 23, P-0870): the
     * lost dispute's ids and amounts, never card data; null for other cases.
     */
    dispute: z
      .object({
        dispute_id: z.uuid(),
        provider_dispute_id: z.string(),
        transaction_id: z.uuid(),
        amount_usd_cents: z.number().int().nonnegative(),
        status: z.enum(DISPUTE_STATUSES),
        closed_at: z.iso.datetime().nullable(),
      })
      .nullable(),
    /**
     * What the case suggests a moderator does (MOD-10 rule 23): a chargeback review case suggests
     * a restriction with source `chargeback` and reason `chargeback`, confirmed through the
     * `sanction` decision or dismissed. Never applied by itself. Null for other cases.
     */
    suggestion: z
      .object({
        action: z.literal('restrict'),
        source: z.literal('chargeback'),
        reason_code: z.literal('chargeback'),
      })
      .nullable(),
    claimed_by: AdminRefSchema.nullable(),
    claimed_at: z.iso.datetime().nullable(),
    decision: ModerationActionSchema.nullable(),
    decided_at: z.iso.datetime().nullable(),
    escalated_at: z.iso.datetime().nullable(),
    /** A ban or erasure waiting for its second admin (rule 20). */
    pending_approval_id: z.uuid().nullable(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminCase');
/**
 * A row of `GET /cases` (P-1043 (TRX-819); survey P-1040): the case without the subject's
 * `country` and without the chargeback `dispute` block, which the queue never shows; the detail
 * and the case writes answer them.
 */
export const AdminCaseListItemSchema = AdminCaseSchema.omit({ subject: true, dispute: true })
  .extend({ subject: MemberRefSchema.omit({ country: true }) })
  .openapi('AdminCaseListItem', {
    description:
      'A case as the queue shows it: no `subject.country` and no `dispute`; `GET /cases/{id}` answers them.',
  });
export const AdminCasePageSchema = cursorPage(AdminCaseListItemSchema).openapi('AdminCasePage');

export const CASE_CLAIMED_BY = ['me', 'unclaimed', 'anyone'] as const;
export const AdminCaseListQuerySchema = z
  .object({
    ...directedListQuerySchema(
      ['priority:desc', 'sla_due_at:asc', 'created_at:desc'],
      'priority:desc',
    ).shape,
    kind: CaseKindSchema.optional(),
    status: CaseStatusSchema.optional(),
    priority: z.coerce.number().pipe(PrioritySchema).optional(),
    country: IsoCountrySchema.optional(),
    claimed_by: z.enum(CASE_CLAIMED_BY).default('anyone'),
    overdue: z.stringbool().optional(),
    reason_key: ReportReasonKeySchema.optional(),
    context: ReportContextSchema.optional(),
    human_within_1h: z.stringbool().optional(),
  })
  .openapi('AdminCaseListQuery');

const ActionRefSchema = z.object({
  id: z.uuid(),
  action: ModerationActionSchema,
  reason_code: z.string(),
  admin: AdminRefSchema.nullable(),
  expires_at: z.iso.datetime().nullable(),
  reverses_action_id: z.uuid().nullable(),
  created_at: z.iso.datetime(),
});

export const AdminAgeCheckSchema = z
  .object({
    id: z.uuid(),
    case_id: z.uuid().nullable(),
    status: z.enum(AGE_CHECK_STATUSES),
    due_at: z.iso.datetime().nullable(),
    /** The member sent an ID image; opened only under `age_checks.view_document` (P-0490). */
    submitted_at: z.iso.datetime().nullable(),
    decided_at: z.iso.datetime().nullable(),
    decided_by: AdminRefSchema.nullable(),
  })
  .openapi('AdminAgeCheck');

export const AdminCaseDetailSchema = z
  .object({
    ...AdminCaseSchema.shape,
    auto_decided: z.boolean(),
    sampled_for_qa: z.boolean(),
    qa: z
      .object({
        verdict: z.enum(['agree', 'disagree']),
        reason: z.string().nullable(),
        by: AdminRefSchema.nullable(),
        at: z.iso.datetime(),
        followup_case_id: z.uuid().nullable(),
      })
      .nullable(),
    /** The subject's sanctions, newest first (at most 50). */
    history: z.array(ActionRefSchema).max(50),
    watchers: z.array(AdminRefSchema),
    watching: z.boolean(),
    age_check: AdminAgeCheckSchema.nullable(),
  })
  .openapi('AdminCaseDetail');

export const AdminCaseClaimSchema = z
  .strictObject({ reason: AdminReasonSchema })
  .openapi('AdminCaseClaim');
export const AdminCaseClaimNextSchema = z
  .strictObject({ kind: CaseKindSchema, reason: AdminReasonSchema })
  .openapi('AdminCaseClaimNext');
export const AdminCaseReleaseSchema = z
  .strictObject({ reason: AdminReasonSchema.optional() })
  .openapi('AdminCaseRelease');
export const AdminCaseAssignSchema = z
  .strictObject({ admin_id: z.uuid(), reason: AdminReasonSchema })
  .openapi('AdminCaseAssign');

/** Decisions a case can record here; sanctions run through MOD-05's commands. */
export const CASE_DECISIONS = [
  'dismiss',
  'warn',
  'hide_content',
  'remove_content',
  'restrict',
  'suspend',
  'ban',
  'escalate',
  'approve_group',
  'remove_group',
  'refund',
] as const satisfies readonly (typeof MODERATION_ACTIONS)[number][];

export const AdminCaseDecideSchema = z
  .strictObject({
    decision: z.enum(CASE_DECISIONS),
    /** A `decision_reasons` code of domain `sanction`. */
    reason_code: ReasonCodeSchema,
    /** Required when the decision affects the member. */
    member_message_key: MemberMessageKeySchema.optional(),
    note: NoteSchema.optional(),
    macro_id: z.uuid().optional(),
    /** Restrict and suspend: hours; left out, open-ended where the sanction allows it. */
    duration_hours: z.number().int().min(1).max(87_600).optional(),
    scope: z.array(z.enum(RESTRICTION_SCOPES)).min(1).max(RESTRICTION_SCOPES.length).optional(),
    /** Rule 26: required when the decision is not the ladder's suggestion. */
    off_ladder_reason: boundedText({ max: 2000, multiline: true }).optional(),
    /** The ladder `version` the suggestion was read from. */
    ladder_version: z.number().int().min(1).optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminCaseDecide');

/**
 * A sanction reason as A14's decide panel offers it (P-0807, TRX-582): open to `cases.claim`, the
 * active codes with the decisions each allows, decided by the server (rule 15: a `minor` reason is
 * never a warning, restriction or suspension; a restriction or suspension needs the reason's member
 * message). Only decisions a case can carry out are listed.
 */
export const AdminCaseReasonSchema = z
  .object({
    code: z.string(),
    category: z.enum(SANCTION_CATEGORIES),
    label_key: z.string(),
    member_message_key: z.string().nullable(),
    is_permanent: z.boolean(),
    allowed_actions: z.array(z.enum(CASE_DECISIONS)),
  })
  .openapi('AdminCaseReason');
export const AdminCaseReasonListSchema = z
  .object({ items: z.array(AdminCaseReasonSchema) })
  .openapi('AdminCaseReasonList');

/**
 * The sanctions ladder's suggestion for a case's member, per reason (P-1200, TRX-974,
 * GAP-MOD09-89; rule 26): what A14's decide panel shows before a decision. The same suggestion
 * the decision is checked against (`suggestLadderStep`), for the reasons of `/cases/reasons`.
 * `suggestion` is null when the reason's category has no steps; `items` is empty when the case
 * has no member. `ladder_version` is sent back with the decision (a changed ladder is a 409).
 */
export const AdminCaseLadderSchema = z
  .object({
    ladder_version: z.number().int().min(1),
    items: z.array(
      z
        .object({
          reason_code: z.string(),
          category: z.enum(SANCTION_CATEGORIES),
          suggestion: z
            .object({ step: LadderStepSchema, prior: z.number().int().nonnegative() })
            .strict()
            .nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .openapi('AdminCaseLadder');

export const AdminCaseWatchSchema = z
  .object({ case_id: z.uuid(), watching: z.boolean() })
  .openapi('AdminCaseWatch');

export const AdminAgeCheckRequestSchema = z
  .strictObject({
    reason_code: ReasonCodeSchema,
    member_message_key: MemberMessageKeySchema,
    reason: AdminReasonSchema,
  })
  .openapi('AdminAgeCheckRequest');
export const AdminAgeCheckDecideSchema = z
  .strictObject({ result: z.enum(['passed', 'failed']), reason: AdminReasonSchema })
  .openapi('AdminAgeCheckDecide');
/** A short-lived signed link to the ID a member sent for an age check (GAP-MOD09-23, P-0490). */
export const AdminAgeCheckDocumentSchema = z
  .object({ url: z.url(), mime_type: z.string(), expires_at: z.iso.datetime() })
  .openapi('AdminAgeCheckDocument');

export const AdminCaseQaSchema = z
  .strictObject({
    verdict: z.enum(['agree', 'disagree']),
    /** Required to disagree (`ck_cases_qa`). */
    qa_reason: boundedText({ min: 5, max: 2000, multiline: true }).optional(),
    reason: AdminReasonSchema,
  })
  .refine((value) => value.verdict === 'agree' || value.qa_reason !== undefined, {
    path: ['qa_reason'],
    message: 'Required to disagree',
    params: { field_code: 'required' },
  })
  .openapi('AdminCaseQa');

// ---- Reports (A14) ---------------------------------------------------------------------------

export const AdminReportSchema = z
  .object({
    id: z.uuid(),
    public_ref: ReportRefSchema,
    subject_type: ReportSubjectSchema,
    subject_id: z.uuid().nullable(),
    reporter: MemberRefSchema.nullable(),
    reported: MemberRefSchema.nullable(),
    context: ReportContextSchema,
    reason_key: ReportReasonKeySchema,
    human_within_1h: z.boolean(),
    details: z.string().nullable(),
    include_messages: z.boolean(),
    also_blocked: z.boolean(),
    status: ReportStatusSchema,
    severity: PrioritySchema,
    sla_due_at: z.iso.datetime(),
    overdue: z.boolean(),
    case_id: z.uuid().nullable(),
    duplicate_of: z.uuid().nullable(),
    resolution_code: z.string().nullable(),
    resolved_at: z.iso.datetime().nullable(),
    reporter_notified_at: z.iso.datetime().nullable(),
    evidence_count: z.number().int().nonnegative(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  })
  .openapi('AdminReport');
/**
 * A row of `GET /reports` (P-1042 (TRX-818); P-1040 F1, MOD-09 rule 1): the report without the
 * reporter and their free text (`reporter`, `details`), which only the detail answers, where the
 * open is audited as `member.view`.
 */
export const AdminReportListItemSchema = AdminReportSchema.omit({
  reporter: true,
  details: true,
}).openapi('AdminReportListItem', {
  description:
    'A report as the list shows it: no `reporter` and no `details`; `GET /reports/{id}` answers them.',
});
export const AdminReportPageSchema =
  cursorPage(AdminReportListItemSchema).openapi('AdminReportPage');

export const AdminReportListQuerySchema = z
  .object({
    ...directedListQuerySchema(
      ['created_at:desc', 'sla_due_at:asc', 'severity:desc'],
      'created_at:desc',
    ).shape,
    public_ref: ReportRefSchema.optional(),
    status: ReportStatusSchema.optional(),
    reason_key: ReportReasonKeySchema.optional(),
    context: ReportContextSchema.optional(),
    severity: z.coerce.number().pipe(PrioritySchema).optional(),
    country: IsoCountrySchema.optional(),
    overdue: z.stringbool().optional(),
    reported_user_id: z.uuid().optional(),
  })
  .openapi('AdminReportListQuery');

export const AdminReportTriageSchema = z
  .strictObject({
    severity: PrioritySchema.optional(),
    status: z.enum(['triaged', 'in_review']).optional(),
    /** The report's case priority. */
    priority: PrioritySchema.optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminReportTriage');
export const AdminReportResolveSchema = z
  .strictObject({
    resolution: z.enum(['actioned', 'dismissed']),
    resolution_code: ReasonCodeSchema,
    reason: AdminReasonSchema,
  })
  .openapi('AdminReportResolve');
export const AdminReportDuplicateSchema = z
  .strictObject({ primary_report_id: z.uuid(), reason: AdminReasonSchema })
  .openapi('AdminReportDuplicate');

/** Evidence opens with a reason (and step-up, the permission's flag); one audit row per open. */
export const AdminEvidenceOpenSchema = z
  .strictObject({ reason: AdminReasonSchema })
  .openapi('AdminEvidenceOpen');

/** One frozen message. The sender is a role, never a name or id (Risk 6). */
const SnapshotMessageSchema = z.object({
  sender: z.enum(['reporter', 'reported_member', 'other']),
  kind: z.string(),
  text: z.string().nullable(),
  sent_at: z.iso.datetime(),
  safety_flags: z.array(z.string()),
});
const SignedMediaSchema = z.object({
  /**
   * The asset the evidence was taken from; null once the asset itself is gone (a reported photo
   * purged after its frozen copy was made, P-1063) and only the frozen copy remains.
   */
  media_id: z.uuid().nullable(),
  /**
   * A short-lived signed GET; the viewer watermarks it. The evidence's frozen copy when it has one
   * (`frozen` true; P-1063, GAP-MOD09-101), else the live asset: a processed photo or clip's
   * rendition, or an evidence upload's clean copy.
   */
  url: z.string().nullable(),
  url_expires_at: z.iso.datetime().nullable(),
  /** True when `url` is the evidence's frozen copy, which outlives the live asset (P-1063). */
  frozen: z.boolean(),
});

export const AdminEvidenceItemSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(REPORT_EVIDENCE_KINDS),
    /** Message and group-message snapshots, in order. */
    messages: z.array(SnapshotMessageSchema).nullable(),
    /** Screenshot and media evidence. */
    media: SignedMediaSchema.nullable(),
    /**
     * Call metadata: time and duration only. `answered` false is a call that rang and was not
     * picked up, `ended` false one with no end recorded; `duration_seconds` is 0 for both, so read
     * it only when both are true.
     */
    call: z
      .object({
        started_at: z.iso.datetime(),
        duration_seconds: z.number().int(),
        answered: z.boolean(),
        ended: z.boolean(),
      })
      .nullable(),
    /** Profile snapshot as frozen. */
    profile: z.record(z.string(), z.unknown()).nullable(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminEvidenceItem');

export const AdminReportEvidenceSchema = z
  .object({
    report_id: z.uuid(),
    public_ref: ReportRefSchema,
    include_messages: z.boolean(),
    items: z.array(AdminEvidenceItemSchema),
    /** For the watermark: the viewing admin's display name and the time of this open. */
    watermark: z.object({ display_name: z.string(), opened_at: z.iso.datetime() }),
    /** `evidence.viewer_idle_minutes`: the viewer closes after this much inactivity. */
    idle_close_minutes: z.number().int().positive(),
  })
  .openapi('AdminReportEvidence');

// ---- Macros (A14, A17) -----------------------------------------------------------------------

const MacroFieldsSchema = {
  name: boundedText({ min: 2, max: 80 }),
  case_kinds: z.array(CaseKindSchema).max(CASE_KINDS.length),
  decision: z.enum(CASE_DECISIONS),
  reason_code: ReasonCodeSchema,
  member_message_key: MemberMessageKeySchema.nullable(),
  duration_hours: z.number().int().min(1).max(87_600).nullable(),
  restriction_scope: z.array(z.enum(RESTRICTION_SCOPES)).min(1).max(5).nullable(),
  /** May use `{nickname}` and `{public_ref}`. */
  note_template: boundedText({ max: 2000, multiline: true }).nullable(),
  is_active: z.boolean(),
};

export const AdminMacroSchema = z
  .object({
    id: z.uuid(),
    domain: z.enum(MACRO_DOMAINS),
    name: z.string(),
    case_kinds: z.array(CaseKindSchema),
    decision: ModerationActionSchema.nullable(),
    reason_code: z.string().nullable(),
    member_message_key: z.string().nullable(),
    duration_hours: z.number().int().nullable(),
    restriction_scope: z.array(z.enum(RESTRICTION_SCOPES)).nullable(),
    note_template: z.string().nullable(),
    is_active: z.boolean(),
    updated_at: z.iso.datetime(),
  })
  .openapi('AdminMacro');
export const AdminMacroListSchema = z
  .object({ items: z.array(AdminMacroSchema) })
  .openapi('AdminMacroList');
export const AdminMacroListQuerySchema = z
  .object({
    case_kind: CaseKindSchema.optional(),
    active: z.stringbool().optional(),
  })
  .openapi('AdminMacroListQuery');
/** Safety macros only here; support macros are MOD-15's. */
export const AdminMacroCreateSchema = z
  .strictObject({
    ...MacroFieldsSchema,
    member_message_key: MacroFieldsSchema.member_message_key.optional(),
    duration_hours: MacroFieldsSchema.duration_hours.optional(),
    restriction_scope: MacroFieldsSchema.restriction_scope.optional(),
    note_template: MacroFieldsSchema.note_template.optional(),
    is_active: z.boolean().default(true),
    reason: AdminReasonSchema,
  })
  .openapi('AdminMacroCreate');
export const AdminMacroPatchSchema = z
  .strictObject({
    name: MacroFieldsSchema.name.optional(),
    case_kinds: MacroFieldsSchema.case_kinds.optional(),
    decision: MacroFieldsSchema.decision.optional(),
    reason_code: MacroFieldsSchema.reason_code.optional(),
    member_message_key: MacroFieldsSchema.member_message_key.optional(),
    duration_hours: MacroFieldsSchema.duration_hours.optional(),
    restriction_scope: MacroFieldsSchema.restriction_scope.optional(),
    note_template: MacroFieldsSchema.note_template.optional(),
    is_active: z.boolean().optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminMacroPatch');
export const AdminReasonOnlySchema = z
  .strictObject({ reason: AdminReasonSchema })
  .openapi('AdminSafetyReason');

// ---- Appeals (A16) ---------------------------------------------------------------------------

export const AdminAppealSchema = z
  .object({
    id: z.uuid(),
    public_ref: z.string().regex(/^A-[1-9][0-9]{0,18}$/),
    member: MemberRefSchema,
    status: AppealStatusSchema,
    /** Exactly one target: a restriction, or a warning (`ck_appeal_target`). */
    target: z.discriminatedUnion('type', [
      z.object({
        type: z.literal('restriction'),
        restriction_id: z.uuid(),
        kind: z.enum(RESTRICTION_KINDS),
        starts_at: z.iso.datetime(),
        ends_at: z.iso.datetime().nullable(),
        lifted_at: z.iso.datetime().nullable(),
      }),
      z.object({ type: z.literal('warning'), moderation_action_id: z.uuid() }),
    ]),
    original: z.object({
      action: ModerationActionSchema,
      reason_code: z.string(),
      decided_by: AdminRefSchema.nullable(),
      decided_at: z.iso.datetime(),
    }),
    excerpt: z.string().max(200),
    case_id: z.uuid().nullable(),
    sla_due_at: z.iso.datetime().nullable(),
    overdue: z.boolean(),
    claimed_at: z.iso.datetime().nullable(),
    /** Rule 24: false when the caller made the original decision. */
    can_decide: z.boolean(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminAppeal');
export const AdminAppealPageSchema = cursorPage(AdminAppealSchema).openapi('AdminAppealPage');
export const AdminAppealListQuerySchema = z
  .object({
    ...directedListQuerySchema(['sla_due_at:asc', 'created_at:desc'], 'sla_due_at:asc').shape,
    status: AppealStatusSchema.optional(),
    sanction_kind: z.enum([...RESTRICTION_KINDS, 'warning']).optional(),
    country: IsoCountrySchema.optional(),
    reason_code: ReasonCodeSchema.optional(),
  })
  .openapi('AdminAppealListQuery');

export const AdminAppealDetailSchema = z
  .object({
    ...AdminAppealSchema.shape,
    text: z.string(),
    original_note: z.string().nullable(),
    history: z.array(ActionRefSchema).max(50),
    evidence_count: z.number().int().nonnegative(),
    decided_by: AdminRefSchema.nullable(),
    decided_at: z.iso.datetime().nullable(),
    decision_note: z.string().nullable(),
    member_message_key: z.string().nullable(),
  })
  .openapi('AdminAppealDetail');

export const AdminAppealDecideSchema = z
  .strictObject({
    decision: z.enum(['uphold', 'overturn']),
    member_message_key: MemberMessageKeySchema,
    decision_note: boundedText({ min: 1, max: 2000, multiline: true }),
    reason: AdminReasonSchema,
  })
  .openapi('AdminAppealDecide');

export const AdminAppealEvidenceSchema = z
  .object({
    appeal_id: z.uuid(),
    items: z.array(
      z.object({ id: z.uuid(), caption: z.string().nullable(), media: SignedMediaSchema }),
    ),
    watermark: z.object({ display_name: z.string(), opened_at: z.iso.datetime() }),
    idle_close_minutes: z.number().int().positive(),
  })
  .openapi('AdminAppealEvidence');

// ---- Sanction reasons (A16) ------------------------------------------------------------------

export const AdminSanctionReasonSchema = z
  .object({
    code: z.string(),
    category: z.enum(SANCTION_CATEGORIES),
    label_key: z.string(),
    member_message_key: z.string().nullable(),
    is_permanent: z.boolean(),
    is_active: z.boolean(),
    sort: z.number().int(),
    /**
     * P-1483 (TRX-1258; GAP-MOD09-103): the text a warning under this reason shows the member
     * (account status `warnings[]`); null: the app's general warning line.
     */
    member_warning_key: z.string().nullable(),
    /** The `If-Match` value of a change (a hash of the row's fields; GAP-MOD09-73). */
    etag: z.string(),
    /**
     * P-1204 (GAP-MOD09-93): the change to this code waiting for a second admin, if any (the
     * newest pending `sanction_reason.update` not past its expiry); A16 sends no second one.
     */
    pending_approval_id: z.uuid().nullable(),
  })
  .openapi('AdminSanctionReason');
export const AdminSanctionReasonListSchema = z
  .object({ items: z.array(AdminSanctionReasonSchema) })
  .openapi('AdminSanctionReasonList');
export const AdminSanctionReasonCodeParamsSchema = z.object({ code: ReasonCodeSchema });
export const AdminSanctionReasonCreateSchema = z
  .strictObject({
    /** Permanent codes start with `permanent` (the table CHECK). */
    code: ReasonCodeSchema,
    category: z.enum(SANCTION_CATEGORIES),
    label_key: MemberMessageKeySchema,
    member_message_key: MemberMessageKeySchema.optional(),
    member_warning_key: MemberMessageKeySchema.optional(),
    is_permanent: z.boolean().default(false),
    sort: z.number().int().min(0).max(32_767).default(0),
    reason: AdminReasonSchema,
  })
  .openapi('AdminSanctionReasonCreate');
export const AdminSanctionReasonPatchSchema = z
  .strictObject({
    category: z.enum(SANCTION_CATEGORIES).optional(),
    label_key: MemberMessageKeySchema.optional(),
    member_message_key: MemberMessageKeySchema.nullable().optional(),
    member_warning_key: MemberMessageKeySchema.nullable().optional(),
    is_active: z.boolean().optional(),
    sort: z.number().int().min(0).max(32_767).optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminSanctionReasonPatch');

// ---- Abuse rules (A17) -----------------------------------------------------------------------

export const ClassifierThresholdSchema = z.object({ min_score: z.number().min(0).max(1) });

export const AdminAbuseRuleSchema = z
  .object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    kind: AbuseRuleKindSchema,
    pattern: z.string().nullable(),
    applies_to: z.array(AbuseSurfaceSchema),
    action: AbuseRuleActionSchema,
    threshold: z.record(z.string(), z.unknown()),
    locales: z.array(AppLocaleSchema),
    is_active: z.boolean(),
    version: z.number().int().min(1),
    hits_7d: z.number().int().nonnegative(),
    pending_approval_id: z.uuid().nullable(),
    updated_by: AdminRefSchema.nullable(),
    updated_at: z.iso.datetime(),
  })
  .openapi('AdminAbuseRule');
export const AdminAbuseRulePageSchema =
  cursorPage(AdminAbuseRuleSchema).openapi('AdminAbuseRulePage');
export const AdminAbuseRuleListQuerySchema = z
  .object({
    ...directedListQuerySchema(['key:asc', 'hits_7d:desc', 'updated_at:desc'], 'key:asc').shape,
    kind: AbuseRuleKindSchema.optional(),
    action: AbuseRuleActionSchema.optional(),
    surface: AbuseSurfaceSchema.optional(),
    locale: AppLocaleSchema.optional(),
    active: z.stringbool().optional(),
  })
  .openapi('AdminAbuseRuleListQuery');

/** The `abuse_rules.key` CHECK (`ck_abuse_rules_key`). */
export const AbuseRuleKeySchema = z.string().regex(/^[a-z0-9_.]{3,80}$/);
export const ABUSE_PATTERN_MAX = 2000;

const RuleFieldsSchema = {
  name: boundedText({ max: 80 }),
  kind: AbuseRuleKindSchema,
  pattern: z.string().min(1).max(ABUSE_PATTERN_MAX).optional(),
  applies_to: z.array(AbuseSurfaceSchema).min(1).max(13),
  action: AbuseRuleActionSchema,
  threshold: z.union([VelocityThresholdSchema, ClassifierThresholdSchema, z.object({})]).optional(),
  locales: z.array(AppLocaleSchema).max(3).default([]),
  is_active: z.boolean().default(true),
};

/** Rule 30 and the pattern requirement; the pattern's own check is the API's (422 on `pattern`). */
const ruleShapeIssues = (
  value: { kind?: string; action?: string; pattern?: string | undefined },
  ctx: z.RefinementCtx,
) => {
  if (
    value.action === 'auto_restrict' &&
    value.kind !== 'velocity' &&
    value.kind !== 'classifier'
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['action'],
      message: 'auto_restrict needs a velocity or classifier rule',
      params: { field_code: 'not_allowed' },
    });
  }
  if ((value.kind === 'keyword' || value.kind === 'regex') && value.pattern === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['pattern'],
      message: 'Required for a keyword or regex rule',
      params: { field_code: 'required' },
    });
  }
};

export const AdminAbuseRuleCreateSchema = z
  .strictObject({ key: AbuseRuleKeySchema, ...RuleFieldsSchema, reason: AdminReasonSchema })
  .superRefine(ruleShapeIssues)
  .openapi('AdminAbuseRuleCreate');

/** A changed rule, whole (the form sends every field); `is_active: false` disables it. */
export const AdminAbuseRulePatchSchema = z
  .strictObject({ ...RuleFieldsSchema, reason: AdminReasonSchema })
  .superRefine(ruleShapeIssues)
  .openapi('AdminAbuseRulePatch');

/** A rule as the form holds it, for a dry run: what it matches, where, and what it does. */
const AbuseRuleDraftSchema = z.strictObject({
  kind: AbuseRuleKindSchema,
  pattern: z.string().min(1).max(ABUSE_PATTERN_MAX).optional(),
  action: AbuseRuleActionSchema,
  applies_to: z.array(AbuseSurfaceSchema).min(1).max(13),
  locales: z.array(AppLocaleSchema).max(3).default([]),
});

const AbuseRuleSampleFields = {
  sample: z.string().min(1).max(2000),
  surface: AbuseSurfaceSchema,
  locale: AppLocaleSchema.optional(),
};

export const AdminAbuseRuleTestSchema = z
  .strictObject({
    ...AbuseRuleSampleFields,
    /** Test this draft in place of the stored rule; left out, the stored rule. */
    draft: AbuseRuleDraftSchema.optional(),
  })
  .openapi('AdminAbuseRuleTest');

/**
 * GAP-MOD09-90 (P-1205, TRX-979): a rule not yet saved, tried before it is sent for approval. The
 * draft is the whole rule; the live set is the surface's active rules with the draft added.
 */
export const AdminAbuseRuleDraftTestSchema = z
  .strictObject({ ...AbuseRuleSampleFields, draft: AbuseRuleDraftSchema })
  .openapi('AdminAbuseRuleDraftTest');

export const ABUSE_TEST_OUTCOMES = ['block_inline', 'warn_receiver', 'flag', 'no_match'] as const;
export const AdminAbuseRuleTestResultSchema = z
  .object({
    /** The rule (or draft) alone. */
    rule: z.enum(ABUSE_TEST_OUTCOMES),
    /** The live rule set, with the draft in place of the rule when one is sent. */
    rule_set: z.enum(ABUSE_TEST_OUTCOMES),
    /**
     * Keys of the live rules that matched; never the matched text (rule 31). A draft not yet saved
     * has no key, so it is not listed.
     */
    matched_rule_keys: z.array(z.string()),
  })
  .openapi('AdminAbuseRuleTestResult');

const CountSchema = z.number().int().nonnegative();
const DayCountSchema = z.object({ day: z.iso.date(), count: CountSchema });

export const AdminAbuseRuleHitSchema = z
  .object({
    id: z.string(),
    member: MemberRefSchema.nullable(),
    surface: z.string(),
    action_taken: AbuseRuleActionSchema,
    subject_ref: z.uuid().nullable(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminAbuseRuleHit');
export const AdminAbuseRuleHitsQuerySchema = z
  .object({ ...CursorQuerySchema.shape, days: z.coerce.number().int().min(1).max(90).default(30) })
  .openapi('AdminAbuseRuleHitsQuery');
export const AdminAbuseRuleHitsSchema = z
  .object({
    ...cursorPage(AdminAbuseRuleHitSchema).shape,
    summary: z.object({
      by_day: z.array(DayCountSchema).max(90),
      by_surface: z.array(z.object({ surface: z.string(), count: CountSchema })),
      by_action: z.array(z.object({ action: AbuseRuleActionSchema, count: CountSchema })),
      top_members: z.array(z.object({ member: MemberRefSchema, count: CountSchema })).max(20),
    }),
  })
  .openapi('AdminAbuseRuleHits');

// ---- Risk (A17) ------------------------------------------------------------------------------

const MemberCountSchema = z.object({ member: MemberRefSchema, count: CountSchema });

export const AdminRiskDaysQuerySchema = z
  .object({
    days: z.coerce.number().int().min(1).max(90).default(30),
    country: IsoCountrySchema.optional(),
  })
  .openapi('AdminRiskDaysQuery');

export const AdminRiskCrossBorderSchema = z
  .object({
    /** `gold.new_account_abroad_ds_7d`. */
    new_gold_abroad_limit: CountSchema,
    new_gold_abroad: z.array(MemberCountSchema).max(100),
    filtered_dm_requests_by_day: z.array(DayCountSchema).max(90),
    money_scam_escalations_by_day: z.array(DayCountSchema).max(90),
    money_report_members: z.array(MemberCountSchema).max(100),
    warned_messages: z
      .array(
        z.object({
          day: z.iso.date(),
          sender_country: z.string().nullable(),
          receiver_country: z.string().nullable(),
          count: CountSchema,
        }),
      )
      .max(2000),
  })
  .openapi('AdminRiskCrossBorder');

export const AdminIdentityLinkSchema = z
  .object({
    id: z.uuid(),
    member: MemberRefSchema,
    linked: MemberRefSchema,
    /** The linked member is banned (shown as text, not colour). */
    linked_banned: z.boolean(),
    link_type: z.enum(IDENTITY_LINK_TYPES),
    confidence: z.number().min(0).max(1),
    review_status: z.enum(IDENTITY_LINK_REVIEWS),
    reviewed_by: AdminRefSchema.nullable(),
    reviewed_at: z.iso.datetime().nullable(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminIdentityLink');
export const AdminIdentityLinkPageSchema =
  cursorPage(AdminIdentityLinkSchema).openapi('AdminIdentityLinkPage');
export const AdminIdentityLinkQuerySchema = z
  .object({ ...CursorQuerySchema.shape, user_id: z.uuid() })
  .openapi('AdminIdentityLinkQuery');
export const AdminIdentityLinkReviewSchema = z
  .strictObject({
    review_status: z.enum(['confirmed', 'not_duplicate']),
    reason: AdminReasonSchema,
  })
  .openapi('AdminIdentityLinkReview');

export const AdminRiskBlocksSchema = z
  .object({
    by_day: z.array(DayCountSchema).max(90),
    by_surface: z.array(z.object({ surface: z.enum(BLOCK_SURFACES), count: CountSchema })),
    /** Members with the `blocked_by_many` trust signal (admin only, rule 33). */
    blocked_by_many: z.array(MemberCountSchema).max(100),
    /** Unblocks over blocks in the window, 0 to 1. */
    unblock_rate: z.number().min(0).max(1),
  })
  .openapi('AdminRiskBlocks');

/** `sha256_hash`: 64 lower-case hex characters. */
export const DeviceHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const AdminDeviceHashParamsSchema = z.object({ hash: DeviceHashSchema });

export const AdminRiskDeviceSchema = z
  .object({
    fingerprint_hash: DeviceHashSchema,
    risk_score: z.number().min(0).max(1),
    risk_reasons: z.array(z.string()),
    linked_users: CountSchema,
    banned_at: z.iso.datetime().nullable(),
    ban_reason: z.string().nullable(),
    banned_by: AdminRefSchema.nullable(),
    pending_approval_id: z.uuid().nullable(),
    first_seen_at: z.iso.datetime(),
    last_seen_at: z.iso.datetime(),
  })
  .openapi('AdminRiskDevice');
export const AdminRiskDevicePageSchema =
  cursorPage(AdminRiskDeviceSchema).openapi('AdminRiskDevicePage');
export const AdminRiskDeviceQuerySchema = z
  .object({
    ...directedListQuerySchema(['risk_score:desc', 'last_seen_at:desc'], 'risk_score:desc').shape,
    banned: z.stringbool().optional(),
  })
  .openapi('AdminRiskDeviceQuery');
export const AdminDeviceBanSchema = z
  .strictObject({ ban_reason: boundedText({ min: 5, max: 500 }), reason: AdminReasonSchema })
  .openapi('AdminDeviceBan');

export const AdminRiskIpSchema = z
  .object({
    ip: z.string(),
    asn: z.number().int().nullable(),
    as_org: z.string().nullable(),
    country: z.string().nullable(),
    is_vpn: z.boolean().nullable(),
    is_hosting: z.boolean().nullable(),
    risk_score: z.number().min(0).max(1),
    updated_at: z.iso.datetime(),
  })
  .openapi('AdminRiskIp');
export const AdminRiskIpPageSchema = cursorPage(AdminRiskIpSchema).openapi('AdminRiskIpPage');
export const AdminRiskIpQuerySchema = z
  .object({
    ...directedListQuerySchema(['risk_score:desc', 'updated_at:desc'], 'risk_score:desc').shape,
    is_vpn: z.stringbool().optional(),
    is_hosting: z.stringbool().optional(),
  })
  .openapi('AdminRiskIpQuery');
