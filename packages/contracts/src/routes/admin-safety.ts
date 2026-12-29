import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema, AdminReasonSchema } from '../schemas/admin';
import {
  AdminAbuseRuleCreateSchema,
  AdminAbuseRuleDraftTestSchema,
  AdminAbuseRuleHitsQuerySchema,
  AdminAbuseRuleHitsSchema,
  AdminAbuseRuleListQuerySchema,
  AdminAbuseRulePageSchema,
  AdminAbuseRulePatchSchema,
  AdminAbuseRuleTestResultSchema,
  AdminAbuseRuleTestSchema,
  AdminAgeCheckDecideSchema,
  AdminAgeCheckDocumentSchema,
  AdminAgeCheckRequestSchema,
  AdminAgeCheckSchema,
  AdminAppealDecideSchema,
  AdminAppealDetailSchema,
  AdminAppealEvidenceSchema,
  AdminAppealListQuerySchema,
  AdminAppealPageSchema,
  AdminCaseAssignSchema,
  AdminCaseClaimNextSchema,
  AdminCaseClaimSchema,
  AdminCaseDecideSchema,
  AdminCaseDetailSchema,
  AdminCaseLadderSchema,
  AdminCaseListQuerySchema,
  AdminCaseReasonListSchema,
  AdminCasePageSchema,
  AdminCaseQaSchema,
  AdminCaseReleaseSchema,
  AdminCaseSchema,
  AdminCaseWatchSchema,
  AdminDeviceBanSchema,
  AdminDeviceHashParamsSchema,
  AdminEvidenceOpenSchema,
  AdminIdentityLinkPageSchema,
  AdminIdentityLinkQuerySchema,
  AdminIdentityLinkReviewSchema,
  AdminIdentityLinkSchema,
  AdminMacroCreateSchema,
  AdminMacroListQuerySchema,
  AdminMacroListSchema,
  AdminMacroPatchSchema,
  AdminMacroSchema,
  AdminReasonOnlySchema,
  AdminReportDuplicateSchema,
  AdminReportEvidenceSchema,
  AdminReportListQuerySchema,
  AdminReportPageSchema,
  AdminReportResolveSchema,
  AdminReportSchema,
  AdminReportTriageSchema,
  AdminRiskBlocksSchema,
  AdminRiskCrossBorderSchema,
  AdminRiskDaysQuerySchema,
  AdminRiskDevicePageSchema,
  AdminRiskDeviceQuerySchema,
  AdminRiskIpPageSchema,
  AdminRiskIpQuerySchema,
  AdminSafetyIdParamsSchema,
  AdminSanctionReasonCodeParamsSchema,
  AdminSanctionReasonCreateSchema,
  AdminSanctionReasonListSchema,
  AdminSanctionReasonPatchSchema,
} from '../schemas/admin-safety';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import { ETagSchema } from '../schemas/primitives';
import {
  AdminSanctionsLadderSchema,
  SanctionsLadderWriteSchema,
} from '../schemas/sanctions-ladder';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Trust and safety on `/admin/v1` (MOD-09-API-01b, P-0483; MOD-09 plan §4.1, §4.3 rules 13–33;
// [ADM A14], [ADM A16], [ADM A17]; TRX-026, TRX-276). Every write takes an `Idempotency-Key`
// and a reason; forms send `If-Match`; a row outside the admin's scope is 404 (rule 15).
// Evidence opens with POST, so the reason travels in the body, never in a URL (TRX-276).

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
] as const satisfies readonly ProblemCode[];
const WRITE = [
  ...READ,
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const IF_MATCH = ['precondition_required', 'precondition_failed'] as const;
const writeHeaders = IdempotencyHeadersSchema;
const writeIfMatchHeaders = z.object({
  ...IdempotencyHeadersSchema.shape,
  ...IfMatchHeadersSchema.shape,
});
const accepted = {
  202: {
    description: 'Sent for approval; nothing has changed yet.',
    content: body(AdminApprovalAcceptedSchema),
  },
};
const noStore = z.object({ 'Cache-Control': z.literal('no-store') });
const common = (tag: string, permission: string) => ({
  tags: [tag],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});

// ---- Cases (A14) -----------------------------------------------------------------------------

const CASES = 'Admin safety: cases';

export const adminCaseListRoute = createRoute({
  ...common(CASES, 'cases.read'),
  method: 'get',
  path: '/cases',
  summary: 'The moderation queue',
  description:
    'Rule 13: `priority` desc then `sla_due_at` asc by default. Rule 15: a queue-scoped reviewer sees their queue’s unclaimed cases and their own claims; a country-scoped admin, that country. A row carries no `subject.country` and no chargeback `dispute` block (P-1043): the detail answers them.',
  request: { query: AdminCaseListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of cases.', content: body(AdminCasePageSchema) },
  },
});

export const adminCaseReasonsRoute = createRoute({
  ...common(CASES, 'cases.claim'),
  method: 'get',
  path: '/cases/reasons',
  summary: 'The reasons a case decision may give',
  description:
    'P-0807 (TRX-582): the active `sanction` reason codes in `sort` order, each with `allowed_actions`, the decisions the server accepts with it (rule 15: a `minor` reason is never a warning, restriction or suspension; a restriction or suspension needs the reason’s member message; dismiss, escalate and ban take any). Open to a holder of `cases.claim` (a reviewer decides without `sanctions.manage`), `macros.manage` (the safety macro editor, P-0819) or `reports.action` (a report’s resolution code, P-0827, TRX-601); any one. The ladder’s suggestion per reason is `GET /cases/{id}/ladder` (P-1200). A plain read, not audited.',
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The reasons.', content: body(AdminCaseReasonListSchema) },
  },
});

export const adminCaseLadderRoute = createRoute({
  ...common(CASES, 'cases.claim'),
  method: 'get',
  path: '/cases/{id}/ladder',
  summary: 'The ladder’s suggestion for a case, per reason',
  description:
    'P-1200 (TRX-974, GAP-MOD09-89): for each active `sanction` reason, what the sanctions ladder suggests for the case’s member (rule 26): the step and how many earlier sanctions of the category count. The same suggestion `POST /cases/{id}/decide` checks the decision against, so a decision on it needs no `off_ladder_reason`. Rule 15 scope (404 outside it); no claim needed. `items` is empty when the case has no member. A plain read, not audited.',
  request: { params: AdminSafetyIdParamsSchema },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: { description: 'The suggestions.', content: body(AdminCaseLadderSchema) },
  },
});

export const adminCaseGetRoute = createRoute({
  ...common(CASES, 'cases.read'),
  method: 'get',
  path: '/cases/{id}',
  summary: 'One case',
  description:
    'The case, the subject’s sanction history, watchers, QA and any age check. Opening it writes `member.view` for the subject.',
  request: { params: AdminSafetyIdParamsSchema },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: { description: 'The case.', content: body(AdminCaseDetailSchema) },
  },
});

export const adminCaseClaimNextRoute = createRoute({
  ...common(CASES, 'cases.claim'),
  method: 'post',
  path: '/cases/claim-next',
  summary: 'Claim the next case of a tab',
  description:
    'Rule 13: the first unclaimed case of the kind in queue order, within scope. None left is 404. Audited `case.claim`.',
  request: { headers: writeHeaders, body: json(AdminCaseClaimNextSchema) },
  responses: {
    ...problemResponses(...WRITE),
    200: { description: 'The claimed case.', content: body(AdminCaseSchema) },
  },
});

export const adminCaseClaimRoute = createRoute({
  ...common(CASES, 'cases.claim'),
  method: 'post',
  path: '/cases/{id}/claim',
  summary: 'Claim a case',
  description:
    'Another admin’s live claim is 409 `already_claimed` (a claim idle past `cases.claim_timeout_minutes` may be taken, rule 14); a decided or closed case is 409 `illegal_state`. Audited `case.claim`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminCaseClaimSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'already_claimed', 'illegal_state'),
    200: { description: 'The claimed case.', content: body(AdminCaseSchema) },
  },
});

export const adminCaseReleaseRoute = createRoute({
  ...common(CASES, 'cases.claim'),
  method: 'post',
  path: '/cases/{id}/release',
  summary: 'Release a claim',
  description:
    'The caller’s claim goes back to the queue. Someone else’s claim is 409 `already_claimed`; no claim is 409 `illegal_state`. Audited `case.release`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminCaseReleaseSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'already_claimed', 'illegal_state'),
    200: { description: 'The released case.', content: body(AdminCaseSchema) },
  },
});

export const adminCaseAssignRoute = createRoute({
  ...common(CASES, 'cases.assign'),
  method: 'post',
  path: '/cases/{id}/assign',
  summary: 'Assign a case to a reviewer',
  description:
    'Claims the case for `admin_id`, who must hold `cases.claim` with a scope covering it (422 `validation` otherwise). Sets `assigned_by`. Audited `case.assign`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminCaseAssignSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'illegal_state'),
    200: { description: 'The assigned case.', content: body(AdminCaseSchema) },
  },
});

export const adminCaseDecideRoute = createRoute({
  ...common(CASES, 'cases.claim'),
  method: 'post',
  path: '/cases/{id}/decide',
  summary: 'Decide a case',
  description:
    'The caller’s claimed case only (409 `already_claimed` or `illegal_state` otherwise). Sanctions run through MOD-05’s commands and need their permissions too (403 `permission` naming it). Rule 26: a decision other than the ladder’s suggestion needs `off_ladder_reason`. Rule 18: a report’s status and resolution change with the case and the reporter gets N22. Rule 20: a ban answers 202 and the case stays claimed until the approval runs. While MOD-05’s sanction commands are not wired, a warn, restrict, suspend or ban decision answers 503 `dependency_unavailable` (GAP-MOD09-40). Audited `case.decide`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminCaseDecideSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'already_claimed', 'illegal_state', 'dependency_unavailable'),
    200: { description: 'The decided case.', content: body(AdminCaseSchema) },
    ...accepted,
  },
});

const watch = (method: 'put' | 'delete', summary: string) =>
  createRoute({
    ...common(CASES, 'cases.read'),
    method,
    path: '/cases/{id}/watch',
    summary,
    description:
      'Watchers are told when the case is decided (`moderation_case_watchers`, GAP-MOD09-06). A repeat changes nothing but is audited, as every admin write is (`case.watch`, `case.unwatch`; MOD-01 rule 37).',
    request: { params: AdminSafetyIdParamsSchema, headers: writeHeaders },
    responses: {
      ...problemResponses(...WRITE),
      200: {
        description: 'Whether the caller watches the case.',
        content: body(AdminCaseWatchSchema),
      },
    },
  });
export const adminCaseWatchRoute = watch('put', 'Watch a case');
export const adminCaseUnwatchRoute = watch('delete', 'Stop watching a case');

export const adminCaseAgeCheckRoute = createRoute({
  ...common(CASES, 'cases.claim'),
  method: 'post',
  path: '/cases/{id}/age-check',
  summary: 'Ask a possible minor for an age check',
  description:
    'Rule 19 (OD-33): the caller’s claimed report case. Hides the profile (`hidden_reason` `age_check`), opens an `age_verification_requests` row and sets the case to `awaiting_member`. One open request per member (409 `already_requested`). Audited `case.decide` with `request_age_check`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminAgeCheckRequestSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'already_claimed', 'illegal_state', 'already_requested'),
    200: { description: 'The open request.', content: body(AdminAgeCheckSchema) },
  },
});

export const adminAgeCheckDecideRoute = createRoute({
  ...common(CASES, 'cases.claim'),
  method: 'post',
  path: '/age-checks/{id}/decide',
  summary: 'Decide an age check',
  description:
    'Passed: the profile shows again and the case is decided. Failed: a confirmed minor is banned with reason `minor` through MOD-05 (202, approval). Only an open request with an ID sent (409 `illegal_state` otherwise).',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminAgeCheckDecideSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'illegal_state'),
    200: { description: 'The decided request.', content: body(AdminAgeCheckSchema) },
    ...accepted,
  },
});

export const adminAgeCheckDocumentRoute = createRoute({
  ...common(CASES, 'age_checks.view_document'),
  method: 'post',
  path: '/age-checks/{id}/document',
  summary: 'Open the ID a member sent for an age check',
  description:
    'GAP-MOD09-23, GAP-MOD09-61: a signed link to the member’s ID in `originals`, valid for 5 minutes. These may be minors’ documents, so the permission is its own: a reason and a step-up within 5 minutes (403 `reauth_required`). Only while the request holds a sent ID (409 `illegal_state`) that has been processed (409 `media_not_ready`; a raw upload is never signed); 503 without storage. The ID is kept after the decision for `retention.age_check_id_days` (12 months, DB-06) and opens in that time; then `retention.purge` deletes it, and the route answers 404 `not_found` (P-1053). Each open writes `age_check.document.view`. Answered with `Cache-Control: no-store`; no `Idempotency-Key`, so nothing is kept for a replay.',
  request: { params: AdminSafetyIdParamsSchema, body: json(AdminEvidenceOpenSchema) },
  responses: {
    ...problemResponses(
      ...READ,
      'not_found',
      'illegal_state',
      'media_not_ready',
      'dependency_unavailable',
    ),
    200: {
      description: 'The signed link.',
      headers: noStore,
      content: body(AdminAgeCheckDocumentSchema),
    },
  },
});

export const adminCaseQaRoute = createRoute({
  ...common(CASES, 'cases.assign'),
  method: 'post',
  path: '/cases/{id}/qa',
  summary: 'Record a QA verdict on a decided case',
  description:
    'A case sampled for QA and decided by someone else (409 `illegal_state` otherwise, `cause` `own_decision` for one’s own). Disagreeing needs `qa_reason` and opens a follow-up case. Audited `case.qa`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminCaseQaSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'illegal_state'),
    200: { description: 'The case with its verdict.', content: body(AdminCaseDetailSchema) },
  },
});

// ---- Reports (A14) ---------------------------------------------------------------------------

const REPORTS = 'Admin safety: reports';

export const adminReportListRoute = createRoute({
  ...common(REPORTS, 'reports.read'),
  method: 'get',
  path: '/reports',
  summary: 'Reports',
  description:
    'Report-centric list; `public_ref` finds one report. A row carries no `reporter` and no `details` (P-1042, MOD-09 rule 1): the detail answers them. Frozen evidence is not here: it opens only through the evidence route.',
  request: { query: AdminReportListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of reports.', content: body(AdminReportPageSchema) },
  },
});

export const adminReportGetRoute = createRoute({
  ...common(REPORTS, 'reports.read'),
  method: 'get',
  path: '/reports/{id}',
  summary: 'One report',
  description:
    'The report by id, for a link to one report (P-0653), with the reporter and their `details`, which the list leaves out. Each open writes one `member.view` audit row per member shown (the reporter and the reported member; P-1042). Outside the admin’s scope, or unknown, it is 404 `not_found`. The `ETag` is the report’s version, the `If-Match` of a triage. Frozen evidence is not here: it opens only through the evidence route.',
  request: { params: AdminSafetyIdParamsSchema },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: {
      description: 'The report.',
      headers: z.object({ ETag: ETagSchema }),
      content: body(AdminReportSchema),
    },
  },
});

export const adminReportTriageRoute = createRoute({
  ...common(REPORTS, 'reports.action'),
  method: 'patch',
  path: '/reports/{id}',
  summary: 'Triage a report',
  description:
    'Severity, status `triaged` or `in_review`, and the case priority. `If-Match` is the report’s `updated_at`. A resolved report is 409 `illegal_state`. Audited `report.triage`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeIfMatchHeaders,
    body: json(AdminReportTriageSchema),
  },
  responses: {
    ...problemResponses(...WRITE, ...IF_MATCH, 'illegal_state'),
    200: {
      description: 'The report.',
      headers: z.object({ ETag: ETagSchema }),
      content: body(AdminReportSchema),
    },
  },
});

export const adminReportResolveRoute = createRoute({
  ...common(REPORTS, 'reports.action'),
  method: 'post',
  path: '/reports/{id}/resolve',
  summary: 'Resolve a report',
  description:
    'Actioned or dismissed with a resolution code; its duplicates close with it; the reporter gets N22 (rule 18). A resolved report is 409 `illegal_state`. Audited `report.resolve`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminReportResolveSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'illegal_state'),
    200: { description: 'The report.', content: body(AdminReportSchema) },
  },
});

export const adminReportDuplicateRoute = createRoute({
  ...common(REPORTS, 'reports.action'),
  method: 'post',
  path: '/reports/{id}/duplicate',
  summary: 'Mark a report a duplicate',
  description:
    'Links the report to an open primary (`duplicate_of`, `ck_reports_duplicate`); its case closes into the primary’s. Itself, a duplicate or a resolved primary is 409 `illegal_state`. Audited `report.duplicate`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminReportDuplicateSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'illegal_state'),
    200: { description: 'The report.', content: body(AdminReportSchema) },
  },
});

export const adminReportEvidenceRoute = createRoute({
  ...common(REPORTS, 'conversations.read_reported'),
  method: 'post',
  path: '/reports/{id}/evidence',
  summary: 'Open a report’s frozen evidence',
  description:
    'Rule 16: the report’s `report_evidence` rows only, never live messages; needs a reason and a step-up within 5 minutes (403 `reauth_required`). Each open writes `report.evidence.view`; if that row cannot be written, 503 `dependency_unavailable` and no evidence. Rule 17: answered with `Cache-Control: no-store`; no `Idempotency-Key`, so nothing is kept for a replay. A screenshot or reported media item links to its frozen copy (`media.frozen` true) once `evidence.freeze` has made one, so it outlives the live asset (P-1063, GAP-MOD09-101); until then, to the live asset. A frozen profile shows only allow-listed profile fields, never contact details, the birth date or a location (P-1043).',
  request: { params: AdminSafetyIdParamsSchema, body: json(AdminEvidenceOpenSchema) },
  responses: {
    ...problemResponses(...READ, 'not_found', 'dependency_unavailable'),
    200: {
      description: 'The frozen evidence.',
      headers: noStore,
      content: body(AdminReportEvidenceSchema),
    },
  },
});

// ---- Macros ----------------------------------------------------------------------------------

const MACROS = 'Admin safety: macros';
const macroEtag = z.object({ ETag: ETagSchema });

export const adminMacroListRoute = createRoute({
  ...common(MACROS, 'cases.read'),
  method: 'get',
  path: '/macros',
  summary: 'Safety macros',
  description:
    'For the decision panel’s picker (`cases.read`) and the safety macros page (`macros.manage`, P-0819); either one. Using a macro still needs the reviewer to confirm.',
  request: { query: AdminMacroListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The macros.', content: body(AdminMacroListSchema) },
  },
});

export const adminMacroCreateRoute = createRoute({
  ...common(MACROS, 'macros.manage'),
  method: 'post',
  path: '/macros',
  summary: 'Add a safety macro',
  description: 'A name in use is 409 `duplicate`. Audited `macro.create`.',
  request: { headers: writeHeaders, body: json(AdminMacroCreateSchema) },
  responses: {
    ...problemResponses(...WRITE, 'duplicate'),
    201: { description: 'The macro.', headers: macroEtag, content: body(AdminMacroSchema) },
  },
});

export const adminMacroPatchRoute = createRoute({
  ...common(MACROS, 'macros.manage'),
  method: 'patch',
  path: '/macros/{id}',
  summary: 'Change a safety macro',
  description: '`If-Match` is the macro’s `updated_at`. Audited `macro.update`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeIfMatchHeaders,
    body: json(AdminMacroPatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE, ...IF_MATCH, 'duplicate'),
    200: { description: 'The macro.', headers: macroEtag, content: body(AdminMacroSchema) },
  },
});

export const adminMacroDeleteRoute = createRoute({
  ...common(MACROS, 'macros.manage'),
  method: 'delete',
  path: '/macros/{id}',
  summary: 'Delete a safety macro',
  description:
    'A macro already used by a decision is kept for the ledger and deactivated instead (`moderation_actions.macro_id`). Audited `macro.delete`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminReasonOnlySchema),
  },
  responses: { ...problemResponses(...WRITE), 204: { description: 'Deleted or deactivated.' } },
});

// ---- Appeals (A16) ---------------------------------------------------------------------------

const APPEALS = 'Admin safety: appeals';

export const adminAppealListRoute = createRoute({
  ...common(APPEALS, 'appeals.decide'),
  method: 'get',
  path: '/appeals',
  summary: 'Appeals',
  description: 'Oldest due first (`appeals.sla_hours`, 48, OD-28); overdue ones are marked.',
  request: { query: AdminAppealListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of appeals.', content: body(AdminAppealPageSchema) },
  },
});

export const adminAppealGetRoute = createRoute({
  ...common(APPEALS, 'appeals.decide'),
  method: 'get',
  path: '/appeals/{id}',
  summary: 'One appeal',
  description:
    'The original decision, the appeal text and the member’s history. `can_decide` is false for the original decider (rule 24). Each open writes one `member.view` audit row for the member (P-1042).',
  request: { params: AdminSafetyIdParamsSchema },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: { description: 'The appeal.', content: body(AdminAppealDetailSchema) },
  },
});

export const adminAppealClaimRoute = createRoute({
  ...common(APPEALS, 'appeals.decide'),
  method: 'post',
  path: '/appeals/{id}/claim',
  summary: 'Claim an appeal',
  description:
    'Moves it to `in_review` and claims its case. The original decider is 409 `illegal_state` with `cause` `original_decider` (rule 24); another admin’s claim is 409 `already_claimed`; a decided or withdrawn appeal 409 `illegal_state`. Audited `appeal.claim`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminReasonOnlySchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'already_claimed', 'illegal_state'),
    200: { description: 'The appeal.', content: body(AdminAppealDetailSchema) },
  },
});

export const adminAppealDecideRoute = createRoute({
  ...common(APPEALS, 'appeals.decide'),
  method: 'post',
  path: '/appeals/{id}/decide',
  summary: 'Uphold or overturn an appeal',
  description:
    'Rule 24: never by the original decider (409 `illegal_state`, `cause` `original_decider`). Rule 25: overturning lifts the sanction and credits the overlapping paid days (`member.credit.create`); overturning a ban goes through the unban approval (202). The member gets N28. Audited `appeal.uphold` or `appeal.overturn`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeHeaders,
    body: json(AdminAppealDecideSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'already_claimed', 'illegal_state'),
    200: { description: 'The decided appeal.', content: body(AdminAppealDetailSchema) },
    ...accepted,
  },
});

export const adminAppealEvidenceRoute = createRoute({
  ...common(APPEALS, 'conversations.read_reported'),
  method: 'post',
  path: '/appeals/{id}/evidence',
  summary: 'Open an appeal’s screenshots',
  description:
    'Gated like reported evidence ([DD §9]): a reason and a step-up within 5 minutes (403 `reauth_required`); each open writes `appeal.evidence.view`. Answered with `Cache-Control: no-store`. Each screenshot links to its frozen copy (`media.frozen` true) once `evidence.freeze` has made one (P-1063, GAP-MOD09-101); until then, to the live upload. A live link is signed only from a rendition stored in the member’s own layout, whatever the asset’s moderation status (rejected, hidden or deleted still shows); an item with no such rendition answers `url` null (P-1043).',
  request: { params: AdminSafetyIdParamsSchema, body: json(AdminEvidenceOpenSchema) },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: {
      description: 'The screenshots.',
      headers: noStore,
      content: body(AdminAppealEvidenceSchema),
    },
  },
});

// ---- Sanctions ladder and reasons (A16) ------------------------------------------------------

const SANCTIONS = 'Admin safety: sanctions';

export const adminSanctionsLadderGetRoute = createRoute({
  ...common(SANCTIONS, 'sanctions.manage'),
  method: 'get',
  path: '/sanctions/ladder',
  summary: 'The sanctions ladder',
  description: 'With its `ETag` (the ladder `version`) for `If-Match`.',
  responses: {
    ...problemResponses(...READ),
    200: {
      description: 'The ladder.',
      headers: z.object({ ETag: ETagSchema }),
      content: body(AdminSanctionsLadderSchema),
    },
  },
});

export const adminSanctionsLadderPutRoute = createRoute({
  ...common(SANCTIONS, 'sanctions.manage'),
  method: 'put',
  path: '/sanctions/ladder',
  summary: 'Change the sanctions ladder (approval)',
  description:
    'Rule 27: every category has a step, `minor` is one ban, nothing follows a ban; a problem is 422 `validation` with the step’s path. Always an approval request (`sanctions.ladder.update.request`); approved, the version goes up by one (`sanctions.ladder.update`).',
  request: {
    headers: writeIfMatchHeaders,
    body: json(
      z.object({ ladder: SanctionsLadderWriteSchema, reason: AdminReasonSchema }).strict(),
    ),
  },
  responses: { ...problemResponses(...WRITE, ...IF_MATCH), ...accepted },
});

export const adminSanctionReasonListRoute = createRoute({
  ...common(SANCTIONS, 'sanctions.manage'),
  method: 'get',
  path: '/sanctions/reasons',
  summary: 'Sanction reason codes',
  description: '`decision_reasons` of domain `sanction`, in `sort` order.',
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The reason codes.', content: body(AdminSanctionReasonListSchema) },
  },
});

export const adminSanctionReasonCreateRoute = createRoute({
  ...common(SANCTIONS, 'sanctions.manage'),
  method: 'post',
  path: '/sanctions/reasons',
  summary: 'Add a sanction reason code (approval)',
  description:
    'A code in use is 409 `duplicate`; a permanent code starts with `permanent` (422). An approval request.',
  request: { headers: writeHeaders, body: json(AdminSanctionReasonCreateSchema) },
  responses: { ...problemResponses(...WRITE, 'duplicate'), ...accepted },
});

export const adminSanctionReasonPatchRoute = createRoute({
  ...common(SANCTIONS, 'sanctions.manage'),
  method: 'patch',
  path: '/sanctions/reasons/{code}',
  summary: 'Change a sanction reason code (approval)',
  description:
    'The code is immutable; retire one with `is_active: false`. `If-Match` is the row’s ETag from the list. An approval request.',
  request: {
    params: AdminSanctionReasonCodeParamsSchema,
    headers: writeIfMatchHeaders,
    body: json(AdminSanctionReasonPatchSchema),
  },
  // Retiring a code active safety macros still use is refused (P-0968: declared, GAP-MOD19-11).
  responses: { ...problemResponses(...WRITE, ...IF_MATCH, 'illegal_state'), ...accepted },
});

// ---- Abuse rules (A17) -----------------------------------------------------------------------

const RULES = 'Admin safety: abuse rules';
const PATTERN_REFUSAL =
  'A pattern that fails the server’s compile or complexity check is 422 `validation` with a field error on `pattern` naming the problem and its character position (rule 29).';

export const adminAbuseRuleListRoute = createRoute({
  ...common(RULES, 'cases.read'),
  method: 'get',
  path: '/abuse-rules',
  summary: 'Abuse rules',
  description: 'With hits over 7 days and any pending approval. `version` is the `If-Match` value.',
  request: { query: AdminAbuseRuleListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of rules.', content: body(AdminAbuseRulePageSchema) },
  },
});

export const adminAbuseRuleCreateRoute = createRoute({
  ...common(RULES, 'abuse_rules.manage'),
  method: 'post',
  path: '/abuse-rules',
  summary: 'Add an abuse rule (approval)',
  description: `Rule 28: an approval request (\`abuse_rule.create.request\`). Rule 30: \`auto_restrict\` only for velocity and classifier rules. ${PATTERN_REFUSAL} A key in use is 409 \`duplicate\`.`,
  request: { headers: writeHeaders, body: json(AdminAbuseRuleCreateSchema) },
  responses: { ...problemResponses(...WRITE, 'duplicate'), ...accepted },
});

export const adminAbuseRulePatchRoute = createRoute({
  ...common(RULES, 'abuse_rules.manage'),
  method: 'patch',
  path: '/abuse-rules/{id}',
  summary: 'Change or disable an abuse rule (approval)',
  description: `Rule 28: an approval request; approved, \`version\` goes up by one and the client pack is republished. \`If-Match\` is the rule's \`version\`. ${PATTERN_REFUSAL}`,
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeIfMatchHeaders,
    body: json(AdminAbuseRulePatchSchema),
  },
  responses: { ...problemResponses(...WRITE, ...IF_MATCH), ...accepted },
});

export const adminAbuseRuleTestRoute = createRoute({
  ...common(RULES, 'cases.read'),
  // The API limits the dry run (`admin.abuse_rule_test`, seeded); P-0968 names it here.
  [RATE_LIMIT_POLICY_EXTENSION]: 'admin.abuse_rule_test',
  method: 'post',
  path: '/abuse-rules/{id}/test',
  summary: 'Dry-run a rule',
  description: `Rule 31: the sample is never stored; the audit row \`abuse_rule.test\` holds counts only. ${PATTERN_REFUSAL}`,
  request: { params: AdminSafetyIdParamsSchema, body: json(AdminAbuseRuleTestSchema) },
  responses: {
    ...problemResponses(...READ, 'not_found', 'rate_limited'),
    200: { description: 'What the rule would do.', content: body(AdminAbuseRuleTestResultSchema) },
  },
});

// GAP-MOD09-90 (P-1205, TRX-979): the new-rule form's dry run, before the rule exists.
export const adminAbuseRuleDraftTestRoute = createRoute({
  ...common(RULES, 'cases.read'),
  [RATE_LIMIT_POLICY_EXTENSION]: 'admin.abuse_rule_test',
  method: 'post',
  path: '/abuse-rules/test',
  summary: 'Dry-run a new rule',
  description: `A rule not yet saved, tried on a sample: alone, and with the surface's live rules. Rule 31: the sample is never stored; the audit row \`abuse_rule.test\` (no target) holds counts only. ${PATTERN_REFUSAL}`,
  request: { body: json(AdminAbuseRuleDraftTestSchema) },
  responses: {
    ...problemResponses(...READ, 'rate_limited'),
    200: { description: 'What the rule would do.', content: body(AdminAbuseRuleTestResultSchema) },
  },
});

export const adminAbuseRuleHitsRoute = createRoute({
  ...common(RULES, 'cases.read'),
  method: 'get',
  path: '/abuse-rules/{id}/hits',
  summary: 'A rule’s hits',
  description: 'Totals and recent hits. No matched text is stored or shown (rule 31).',
  request: { params: AdminSafetyIdParamsSchema, query: AdminAbuseRuleHitsQuerySchema },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: { description: 'The hits.', content: body(AdminAbuseRuleHitsSchema) },
  },
});

// ---- Risk (A17) ------------------------------------------------------------------------------

const RISK = 'Admin safety: risk';

export const adminRiskCrossBorderRoute = createRoute({
  ...common(RISK, 'cases.read'),
  method: 'get',
  path: '/risk/cross-border',
  summary: 'Cross-border risk',
  description: 'Counts only; message text never appears.',
  request: { query: AdminRiskDaysQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The cross-border view.', content: body(AdminRiskCrossBorderSchema) },
  },
});

export const adminRiskIdentityLinksRoute = createRoute({
  ...common(RISK, 'cases.read'),
  method: 'get',
  path: '/risk/identity-links',
  summary: 'A member’s related accounts',
  description: 'Links of the member either way, highest confidence first.',
  request: { query: AdminIdentityLinkQuerySchema },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: { description: 'One page of links.', content: body(AdminIdentityLinkPageSchema) },
  },
});

export const adminRiskIdentityLinkReviewRoute = createRoute({
  ...common(RISK, 'cases.claim'),
  method: 'patch',
  path: '/risk/identity-links/{id}',
  summary: 'Review a related-account link',
  description:
    'Confirmed or not a duplicate (GAP-MOD09-06). `If-Match` is the link’s `reviewed_at`, or `"unreviewed"`. Audited `risk.identity_link.review`.',
  request: {
    params: AdminSafetyIdParamsSchema,
    headers: writeIfMatchHeaders,
    body: json(AdminIdentityLinkReviewSchema),
  },
  responses: {
    ...problemResponses(...WRITE, ...IF_MATCH),
    200: { description: 'The link.', content: body(AdminIdentityLinkSchema) },
  },
});

export const adminRiskBlocksRoute = createRoute({
  ...common(RISK, 'cases.read'),
  method: 'get',
  path: '/risk/blocks',
  summary: 'Block analytics',
  description: 'Counts only; who blocked whom is never listed.',
  request: { query: AdminRiskDaysQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The block view.', content: body(AdminRiskBlocksSchema) },
  },
});

export const adminRiskDevicesRoute = createRoute({
  ...common(RISK, 'network.read'),
  method: 'get',
  path: '/risk/devices',
  summary: 'Device reputation',
  description: 'Device fingerprints by risk.',
  request: { query: AdminRiskDeviceQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of devices.', content: body(AdminRiskDevicePageSchema) },
  },
});

const deviceBan = (verb: 'ban' | 'unban', summary: string, description: string) =>
  createRoute({
    ...common(RISK, 'users.ban'),
    method: 'post',
    path: `/risk/devices/{hash}/${verb}`,
    summary,
    description,
    request: {
      params: AdminDeviceHashParamsSchema,
      headers: writeHeaders,
      body: json(verb === 'ban' ? AdminDeviceBanSchema : AdminReasonOnlySchema),
    },
    responses: { ...problemResponses(...WRITE, 'illegal_state'), ...accepted },
  });
export const adminRiskDeviceBanRoute = deviceBan(
  'ban',
  'Ban a device (approval)',
  'An approval request (`risk.device.ban.request`); a banned device is 409 `illegal_state`.',
);
export const adminRiskDeviceUnbanRoute = deviceBan(
  'unban',
  'Lift a device ban (approval)',
  'An approval request (`risk.device.unban.request`); a device not banned is 409 `illegal_state`.',
);

export const adminRiskIpsRoute = createRoute({
  ...common(RISK, 'network.read'),
  method: 'get',
  path: '/risk/ips',
  summary: 'IP reputation',
  description: 'IP addresses by risk; the network view (A32) has the detail.',
  request: { query: AdminRiskIpQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of IP addresses.', content: body(AdminRiskIpPageSchema) },
  },
});

/** Every route of this file: the planned admin document until the handlers exist (P-0483). */
export const ADMIN_SAFETY_ROUTES = [
  adminCaseListRoute,
  adminCaseReasonsRoute,
  adminCaseLadderRoute,
  adminCaseGetRoute,
  adminCaseClaimNextRoute,
  adminCaseClaimRoute,
  adminCaseReleaseRoute,
  adminCaseAssignRoute,
  adminCaseDecideRoute,
  adminCaseWatchRoute,
  adminCaseUnwatchRoute,
  adminCaseAgeCheckRoute,
  adminAgeCheckDecideRoute,
  adminAgeCheckDocumentRoute,
  adminCaseQaRoute,
  adminReportListRoute,
  adminReportGetRoute,
  adminReportTriageRoute,
  adminReportResolveRoute,
  adminReportDuplicateRoute,
  adminReportEvidenceRoute,
  adminMacroListRoute,
  adminMacroCreateRoute,
  adminMacroPatchRoute,
  adminMacroDeleteRoute,
  adminAppealListRoute,
  adminAppealGetRoute,
  adminAppealClaimRoute,
  adminAppealDecideRoute,
  adminAppealEvidenceRoute,
  adminSanctionsLadderGetRoute,
  adminSanctionsLadderPutRoute,
  adminSanctionReasonListRoute,
  adminSanctionReasonCreateRoute,
  adminSanctionReasonPatchRoute,
  adminAbuseRuleListRoute,
  adminAbuseRuleCreateRoute,
  adminAbuseRulePatchRoute,
  adminAbuseRuleTestRoute,
  adminAbuseRuleDraftTestRoute,
  adminAbuseRuleHitsRoute,
  adminRiskCrossBorderRoute,
  adminRiskIdentityLinksRoute,
  adminRiskIdentityLinkReviewRoute,
  adminRiskBlocksRoute,
  adminRiskDevicesRoute,
  adminRiskDeviceBanRoute,
  adminRiskDeviceUnbanRoute,
  adminRiskIpsRoute,
] as const;
