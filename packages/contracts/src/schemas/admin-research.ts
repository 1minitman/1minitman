import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { GenderSchema } from './member-onboarding';
import { CalendarDateSchema } from './primitives';
import { boundedText } from './text';

// `/admin/v1/research` (MOD-18-API-06, P-0954; MOD-18 plan §4.1 and rules 21–28; [ADM A35]): usability
// studies, their tasks, pseudonymous participants, moderated sessions with their task results, the
// findings, and the scorecard. Participants are pseudonyms (`P01`…); no field names or links a
// member (rule 27). Bounds are the schema's own [SQL]; text without one has none here either.

export const RESEARCH_STUDY_STATUSES = ['planned', 'running', 'analysing', 'closed'] as const;
export const RESEARCH_AGE_BANDS = ['23-27', '28-32', '33-40', '41-45'] as const;
export const RESEARCH_NETWORKS = ['mobile_data', 'wifi'] as const;
export const RESEARCH_TASK_OUTCOMES = ['success', 'partial', 'fail', 'skipped'] as const;
export const RESEARCH_FINDING_SEVERITIES = ['critical', 'major', 'minor', 'cosmetic'] as const;
export const RESEARCH_FINDING_STATUSES = ['open', 'fixing', 'fixed', 'wont_fix'] as const;

const Id = z.uuid();
const Timestamp = z.iso.datetime();
const Text = boundedText({ min: 1 });
const OptionalText = boundedText({ min: 1 }).nullable().optional();

export const ResearchIdParamsSchema = z.object({ id: Id }).openapi('ResearchIdParams');
export const ResearchTaskParamsSchema = z
  .object({ id: Id, taskId: Id })
  .openapi('ResearchTaskParams');
export const ResearchStudyFilterSchema = z.object({ study_id: Id }).openapi('ResearchStudyFilter');

// ---- studies

const StudyTargets = {
  target_sus: z.number().min(0).max(100),
  target_trust: z.number().min(0).max(10),
  target_task_success: z.number().min(0).max(1),
};

export const ResearchStudySchema = z
  .object({
    id: Id,
    code: z.string(),
    name: z.string(),
    city_id: z.number().int().nullable(),
    method: z.string(),
    starts_on: CalendarDateSchema.nullable(),
    ends_on: CalendarDateSchema.nullable(),
    ...StudyTargets,
    target_sessions: z.number().int().positive().nullable(),
    status: z.enum(RESEARCH_STUDY_STATUSES),
    created_at: Timestamp,
  })
  .openapi('ResearchStudy');

export const ResearchStudiesSchema = z
  .object({ items: z.array(ResearchStudySchema) })
  .openapi('ResearchStudies');

export const ResearchStudyCreateSchema = z
  .object({
    code: Text,
    name: Text,
    city_id: z.number().int().nullable().optional(),
    method: Text.optional(),
    starts_on: CalendarDateSchema.nullable().optional(),
    ends_on: CalendarDateSchema.nullable().optional(),
    target_sus: StudyTargets.target_sus.optional(),
    target_trust: StudyTargets.target_trust.optional(),
    target_task_success: StudyTargets.target_task_success.optional(),
    target_sessions: z.number().int().positive().nullable().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchStudyCreate');

/** Targets may be edited mid-study; the scorecard reads them as they are now. */
export const ResearchStudyPatchSchema = z
  .object({
    name: Text.optional(),
    city_id: z.number().int().nullable().optional(),
    method: Text.optional(),
    starts_on: CalendarDateSchema.nullable().optional(),
    ends_on: CalendarDateSchema.nullable().optional(),
    target_sus: StudyTargets.target_sus.optional(),
    target_trust: StudyTargets.target_trust.optional(),
    target_task_success: StudyTargets.target_task_success.optional(),
    target_sessions: z.number().int().positive().nullable().optional(),
    status: z.enum(RESEARCH_STUDY_STATUSES).optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchStudyPatch');

// ---- tasks

export const ResearchTaskSchema = z
  .object({
    id: Id,
    study_id: Id,
    task_no: z.number().int().min(1).max(20),
    title: z.string(),
    start_screen: z.string().nullable(),
    end_screen: z.string().nullable(),
    success_criteria: z.string(),
    /** Seconds (TRX-090); null: no target. */
    target_time_s: z.number().int().positive().nullable(),
  })
  .openapi('ResearchTask');

export const ResearchTasksSchema = z
  .object({ items: z.array(ResearchTaskSchema) })
  .openapi('ResearchTasks');

export const ResearchTaskCreateSchema = z
  .object({
    task_no: z.number().int().min(1).max(20),
    title: Text,
    start_screen: OptionalText,
    end_screen: OptionalText,
    success_criteria: Text,
    target_time_s: z.number().int().positive().nullable().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchTaskCreate');

export const ResearchTaskPatchSchema = z
  .object({
    title: Text.optional(),
    start_screen: OptionalText,
    end_screen: OptionalText,
    success_criteria: Text.optional(),
    target_time_s: z.number().int().positive().nullable().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchTaskPatch');

// ---- participants

const Pseudonym = z
  .string()
  .regex(/^P[0-9]{2}$/)
  .openapi({ description: 'P01 to P99; identities stay on paper, outside the data.' });

const ParticipantFields = {
  age_band: z.enum(RESEARCH_AGE_BANDS).nullable(),
  gender: GenderSchema.nullable(),
  device_model: z.string().nullable(),
  network: z.enum(RESEARCH_NETWORKS).nullable(),
  consent_signed_at: Timestamp.nullable(),
  incentive_minor: z.number().int().nonnegative().nullable(),
  incentive_currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable(),
  incentive_paid_at: Timestamp.nullable(),
};

export const ResearchParticipantSchema = z
  .object({ id: Id, study_id: Id, pseudonym: z.string(), ...ParticipantFields })
  .openapi('ResearchParticipant');

export const ResearchParticipantsSchema = z
  .object({ items: z.array(ResearchParticipantSchema) })
  .openapi('ResearchParticipants');

const optional = <T extends Record<string, z.ZodType>>(fields: T) =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])) as {
    [K in keyof T]: z.ZodOptional<T[K]>;
  };

export const ResearchParticipantCreateSchema = z
  .object({
    study_id: Id,
    pseudonym: Pseudonym,
    ...optional(ParticipantFields),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchParticipantCreate');

export const ResearchParticipantPatchSchema = z
  .object({ ...optional(ParticipantFields), reason: AdminReasonSchema })
  .strict()
  .openapi('ResearchParticipantPatch');

// ---- sessions

/** Rule 21: the ten SUS answers together, each 1–5. */
const SusResponses = z.array(z.number().int().min(1).max(5)).length(10);

export const ResearchSessionSchema = z
  .object({
    id: Id,
    study_id: Id,
    participant_id: Id,
    moderator_admin_id: Id.nullable(),
    app_build: z.string().nullable(),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
    sus_responses: z.array(z.number().int()).nullable(),
    /** The database's generated score (rule 23); null without the ten answers. */
    sus_score: z.number().nullable(),
    trust_score: z.number().int().min(0).max(10).nullable(),
    comments: z.string().nullable(),
    promise_check: z.boolean().nullable(),
    explains_spec: z.boolean().nullable(),
    /** Partial answers until completion (the tablet form's draft). */
    draft: z.record(z.string(), z.unknown()).nullable(),
    completed_at: Timestamp.nullable(),
  })
  .openapi('ResearchSession');

export const ResearchSessionsSchema = z
  .object({ items: z.array(ResearchSessionSchema) })
  .openapi('ResearchSessions');

export const ResearchSessionCreateSchema = z
  .object({
    study_id: Id,
    participant_id: Id,
    started_at: Timestamp,
    app_build: OptionalText,
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchSessionCreate');

/**
 * Saves the draft and the answers; `complete: true` sets `completed_at` once every task of the
 * study has a result (rule 22). A completed session is final.
 */
export const ResearchSessionPatchSchema = z
  .object({
    draft: z.record(z.string(), z.unknown()).nullable().optional(),
    sus_responses: SusResponses.nullable().optional(),
    trust_score: z.number().int().min(0).max(10).nullable().optional(),
    comments: OptionalText,
    promise_check: z.boolean().nullable().optional(),
    explains_spec: z.boolean().nullable().optional(),
    ended_at: Timestamp.nullable().optional(),
    complete: z.literal(true).optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchSessionPatch');

export const ResearchTaskResultSchema = z
  .object({
    task_id: Id,
    outcome: z.enum(RESEARCH_TASK_OUTCOMES),
    critical_error: z.boolean(),
    time_on_task_s: z.number().int().nonnegative().nullable(),
    error_count: z.number().int().nonnegative(),
    notes: z.string().nullable(),
  })
  .openapi('ResearchTaskResult');

export const ResearchTaskResultsSchema = z
  .object({ items: z.array(ResearchTaskResultSchema) })
  .openapi('ResearchTaskResults');

/** `PUT …/task-results`: the session's full set, replacing what was there. */
export const ResearchTaskResultsPutSchema = z
  .object({
    results: z.array(
      z
        .object({
          task_id: Id,
          outcome: z.enum(RESEARCH_TASK_OUTCOMES),
          critical_error: z.boolean().optional(),
          time_on_task_s: z.number().int().nonnegative().nullable().optional(),
          error_count: z.number().int().nonnegative().optional(),
          notes: OptionalText,
        })
        .strict(),
    ),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchTaskResultsPut');

// ---- findings

export const ResearchFindingSchema = z
  .object({
    id: Id,
    study_id: Id,
    theme: z.string(),
    severity: z.enum(RESEARCH_FINDING_SEVERITIES),
    mentioned_by: z.number().int().positive(),
    screen_codes: z.array(z.string()),
    status: z.enum(RESEARCH_FINDING_STATUSES),
    fixed_in_version: z.string().nullable(),
    risk_accepted_by: Id.nullable(),
    risk_accepted_at: Timestamp.nullable(),
    risk_note: z.string().nullable(),
    created_at: Timestamp,
  })
  .openapi('ResearchFinding');

export const ResearchFindingsSchema = z
  .object({ items: z.array(ResearchFindingSchema) })
  .openapi('ResearchFindings');

export const ResearchFindingCreateSchema = z
  .object({
    study_id: Id,
    theme: Text,
    severity: z.enum(RESEARCH_FINDING_SEVERITIES),
    mentioned_by: z.number().int().positive().optional(),
    screen_codes: z.array(Text).optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchFindingCreate');

/**
 * `accept_risk: true` records the deciding admin and the time, with `risk_note`; only a
 * `wont_fix` finding takes it (rule 26). `accept_risk: false` clears it.
 */
export const ResearchFindingPatchSchema = z
  .object({
    theme: Text.optional(),
    severity: z.enum(RESEARCH_FINDING_SEVERITIES).optional(),
    mentioned_by: z.number().int().positive().optional(),
    screen_codes: z.array(Text).optional(),
    status: z.enum(RESEARCH_FINDING_STATUSES).optional(),
    fixed_in_version: OptionalText,
    accept_risk: z.boolean().optional(),
    risk_note: boundedText({ min: 1, max: 1000, multiline: true }).nullable().optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('ResearchFindingPatch');

// ---- the scorecard

const Met = z
  .boolean()
  .nullable()
  .openapi({ description: 'Null while there is nothing to compare.' });

export const ResearchSummarySchema = z
  .object({
    study_id: Id,
    code: z.string(),
    /** Completed sessions (migration 0269: drafts are left out). */
    sessions: z.number().int().nonnegative(),
    target_sessions: z.number().int().positive().nullable(),
    mean_sus: z.number().nullable(),
    target_sus: z.number(),
    mean_trust: z.number().nullable(),
    target_trust: z.number(),
    task_success_rate: z.number().nullable(),
    target_task_success: z.number(),
    met: z.object({ sus: Met, trust: Met, task_success: Met, sessions: Met }),
    per_task: z.array(
      z.object({
        task_no: z.number().int(),
        title: z.string(),
        attempts: z.number().int().nonnegative(),
        successes: z.number().int().nonnegative(),
        success_rate: z.number().nullable(),
        median_time_s: z.number().nullable(),
        target_time_s: z.number().int().nullable(),
      }),
    ),
    /** TRX-090's two observations over completed sessions: yes, no, not recorded. */
    observations: z.object({
      promise_check: z.object({
        yes: z.number().int(),
        no: z.number().int(),
        unknown: z.number().int(),
      }),
      explains_spec: z.object({
        yes: z.number().int(),
        no: z.number().int(),
        unknown: z.number().int(),
      }),
    }),
    /**
     * Rule 25, strict: false while any finding raised by 3 or more people is not fixed. Whether an
     * accepted-risk `wont_fix` finding passes is the owner's (GAP-MOD18-10, open), so both readings
     * are given and neither is chosen.
     */
    pass_bar_strict: z.boolean(),
    /** Rule 25 with accepted-risk `wont_fix` findings counted as passing (pending the owner). */
    pass_bar_with_accepted_risk: z.boolean(),
    /** The findings the two readings differ on: 3 or more mentions, `wont_fix`, risk accepted. */
    accepted_risk_findings: z.array(
      z.object({
        id: Id,
        theme: z.string(),
        mentioned_by: z.number().int(),
        risk_accepted_at: Timestamp,
      }),
    ),
  })
  .openapi('ResearchSummary');

// ---- the export (P-0963)

/** `POST …/studies/{id}/export`: CSV only; XLSX and PDF wait for a library (GAP-MOD18-24). */
export const ResearchExportSchema = z
  .object({ format: z.enum(['csv']), reason: AdminReasonSchema })
  .strict()
  .openapi('ResearchExport');
