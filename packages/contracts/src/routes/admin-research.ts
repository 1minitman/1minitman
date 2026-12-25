import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminExportSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ResearchExportSchema,
  ResearchFindingCreateSchema,
  ResearchFindingPatchSchema,
  ResearchFindingSchema,
  ResearchFindingsSchema,
  ResearchIdParamsSchema,
  ResearchParticipantCreateSchema,
  ResearchParticipantPatchSchema,
  ResearchParticipantSchema,
  ResearchParticipantsSchema,
  ResearchSessionCreateSchema,
  ResearchSessionPatchSchema,
  ResearchSessionSchema,
  ResearchSessionsSchema,
  ResearchStudiesSchema,
  ResearchStudyCreateSchema,
  ResearchStudyFilterSchema,
  ResearchStudyPatchSchema,
  ResearchStudySchema,
  ResearchSummarySchema,
  ResearchTaskCreateSchema,
  ResearchTaskParamsSchema,
  ResearchTaskPatchSchema,
  ResearchTaskResultsPutSchema,
  ResearchTaskResultsSchema,
  ResearchTaskSchema,
  ResearchTasksSchema,
} from '../schemas/admin-research';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1/research` (A35; MOD-18-API-06, P-0954; MOD-18 plan §4.1, rules 21–28). Reads of the
// study list, a study and its scorecard need `analytics.read`; everything else `research.manage`.
// Every write carries a reason and writes its audit event; a POST also an Idempotency-Key. The
// export (`POST …/studies/{id}/export`) is P-0963. Participants are pseudonyms only (rule 27).

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
] as const satisfies readonly ProblemCode[];
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'duplicate',
  'illegal_state',
] as const satisfies readonly ProblemCode[];
const POST_PROBLEMS = [
  ...WRITE_PROBLEMS,
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const base = (permission: string) => ({
  tags: ['Admin research'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const read = base('analytics.read');
const manage = base('research.manage');
const ok = <T>(description: string, schema: T) => ({ 200: { description, content: body(schema) } });
const created = <T>(description: string, schema: T) => ({
  201: { description, content: body(schema) },
});

// ---- studies

export const adminResearchStudiesListRoute = createRoute({
  ...read,
  method: 'get',
  path: '/research/studies',
  summary: 'Usability studies (A35)',
  description: 'Newest first.',
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    ...ok('The studies.', ResearchStudiesSchema),
  },
});

export const adminResearchStudyRoute = createRoute({
  ...read,
  method: 'get',
  path: '/research/studies/{id}',
  summary: 'A study (A35)',
  request: { params: ResearchIdParamsSchema },
  responses: { ...problemResponses(...READ_PROBLEMS), ...ok('The study.', ResearchStudySchema) },
});

export const adminResearchStudyCreateRoute = createRoute({
  ...manage,
  method: 'post',
  path: '/research/studies',
  summary: 'Add a study (A35)',
  description: 'A code already used is 409 `duplicate`. Audit `research.study.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(ResearchStudyCreateSchema) },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...created('The study.', ResearchStudySchema),
  },
});

export const adminResearchStudyPatchRoute = createRoute({
  ...manage,
  method: 'patch',
  path: '/research/studies/{id}',
  summary: 'Edit a study, its targets or status (A35)',
  description: 'Audit `research.study.update`.',
  request: {
    params: ResearchIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(ResearchStudyPatchSchema),
  },
  responses: { ...problemResponses(...POST_PROBLEMS), ...ok('The study.', ResearchStudySchema) },
});

export const adminResearchSummaryRoute = createRoute({
  ...read,
  method: 'get',
  path: '/research/studies/{id}/summary',
  summary: 'The scorecard (A35)',
  description:
    'Over completed sessions (`v_research_summary`, migration 0269), with per-task success and median time, TRX-090’s observations, and rule 25’s pass bar read both ways while the owner decides on accepted-risk findings (GAP-MOD18-10).',
  request: { params: ResearchIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    ...ok('The scorecard.', ResearchSummarySchema),
  },
});

// ---- tasks

export const adminResearchTasksListRoute = createRoute({
  ...manage,
  method: 'get',
  path: '/research/studies/{id}/tasks',
  summary: 'A study’s tasks (A35)',
  description: 'In task order.',
  request: { params: ResearchIdParamsSchema },
  responses: { ...problemResponses(...READ_PROBLEMS), ...ok('The tasks.', ResearchTasksSchema) },
});

export const adminResearchTaskCreateRoute = createRoute({
  ...manage,
  method: 'post',
  path: '/research/studies/{id}/tasks',
  summary: 'Add a task (A35)',
  description:
    'A task number already used in the study is 409 `duplicate`. A task may be added after sessions exist; their results then lack it until a full set is saved. Audit `research.study.update`.',
  request: {
    params: ResearchIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(ResearchTaskCreateSchema),
  },
  responses: { ...problemResponses(...POST_PROBLEMS), ...created('The task.', ResearchTaskSchema) },
});

export const adminResearchTaskPatchRoute = createRoute({
  ...manage,
  method: 'patch',
  path: '/research/studies/{id}/tasks/{taskId}',
  summary: 'Edit a task (A35)',
  description: 'Audit `research.study.update`.',
  request: {
    params: ResearchTaskParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(ResearchTaskPatchSchema),
  },
  responses: { ...problemResponses(...POST_PROBLEMS), ...ok('The task.', ResearchTaskSchema) },
});

// ---- participants

export const adminResearchParticipantsListRoute = createRoute({
  ...manage,
  method: 'get',
  path: '/research/participants',
  summary: 'A study’s participants (A35)',
  description: 'By pseudonym. No field identifies a person (rule 27).',
  request: { query: ResearchStudyFilterSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    ...ok('The participants.', ResearchParticipantsSchema),
  },
});

export const adminResearchParticipantCreateRoute = createRoute({
  ...manage,
  method: 'post',
  path: '/research/participants',
  summary: 'Add a participant (A35)',
  description:
    'A pseudonym already used in the study is 409 `duplicate`. Audit `research.participant.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(ResearchParticipantCreateSchema) },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...created('The participant.', ResearchParticipantSchema),
  },
});

export const adminResearchParticipantPatchRoute = createRoute({
  ...manage,
  method: 'patch',
  path: '/research/participants/{id}',
  summary: 'Edit a participant (A35)',
  description: 'Audit `research.participant.update`.',
  request: {
    params: ResearchIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(ResearchParticipantPatchSchema),
  },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...ok('The participant.', ResearchParticipantSchema),
  },
});

// ---- sessions

export const adminResearchSessionsListRoute = createRoute({
  ...manage,
  method: 'get',
  path: '/research/sessions',
  summary: 'A study’s sessions (A35)',
  description: 'Oldest first.',
  request: { query: ResearchStudyFilterSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    ...ok('The sessions.', ResearchSessionsSchema),
  },
});

export const adminResearchSessionRoute = createRoute({
  ...manage,
  method: 'get',
  path: '/research/sessions/{id}',
  summary: 'A session (A35)',
  request: { params: ResearchIdParamsSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    ...ok('The session.', ResearchSessionSchema),
  },
});

export const adminResearchSessionCreateRoute = createRoute({
  ...manage,
  method: 'post',
  path: '/research/sessions',
  summary: 'Start a session (A35)',
  description:
    'One session per participant per study (rule 28): a second is 409 `duplicate`. The participant must belong to the study. Audit `research.session.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(ResearchSessionCreateSchema) },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...created('The session.', ResearchSessionSchema),
  },
});

export const adminResearchSessionPatchRoute = createRoute({
  ...manage,
  method: 'patch',
  path: '/research/sessions/{id}',
  summary: 'Save or complete a session (A35)',
  description:
    'Saves the draft and the answers: the ten SUS answers together, each 1–5, or none (rule 21); trust 0–10. `complete: true` sets `completed_at` once every task of the study has a result (rule 22), else 409 `illegal_state`. A completed session is final (409). The SUS score is the database’s own (rule 23). Audit `research.session.update` or `research.session.complete`.',
  request: {
    params: ResearchIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(ResearchSessionPatchSchema),
  },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...ok('The session.', ResearchSessionSchema),
  },
});

export const adminResearchTaskResultsPutRoute = createRoute({
  ...manage,
  method: 'put',
  path: '/research/sessions/{id}/task-results',
  summary: 'Save a session’s task results (A35)',
  description:
    'The full set, replacing what was saved: at most one result per task, each a task of the session’s study. A completed session is final (409). Audit `research.session.update`.',
  request: {
    params: ResearchIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(ResearchTaskResultsPutSchema),
  },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...ok('The saved results.', ResearchTaskResultsSchema),
  },
});

// ---- findings

export const adminResearchFindingsListRoute = createRoute({
  ...manage,
  method: 'get',
  path: '/research/findings',
  summary: 'A study’s findings (A35)',
  description: 'Most mentioned first.',
  request: { query: ResearchStudyFilterSchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    ...ok('The findings.', ResearchFindingsSchema),
  },
});

export const adminResearchFindingCreateRoute = createRoute({
  ...manage,
  method: 'post',
  path: '/research/findings',
  summary: 'Add a finding (A35)',
  description: 'Audit `research.finding.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(ResearchFindingCreateSchema) },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...created('The finding.', ResearchFindingSchema),
  },
});

export const adminResearchFindingPatchRoute = createRoute({
  ...manage,
  method: 'patch',
  path: '/research/findings/{id}',
  summary: 'Edit a finding, its status or its risk acceptance (A35)',
  description:
    'Risk acceptance only on a `wont_fix` finding (rule 26): `accept_risk: true` otherwise is 422 `not_allowed`, and moving an accepted finding off `wont_fix` clears it. Audit `research.finding.update`.',
  request: {
    params: ResearchIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(ResearchFindingPatchSchema),
  },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    ...ok('The finding.', ResearchFindingSchema),
  },
});

// ---- the export (MOD-18-API-06b, P-0963)

export const adminResearchExportRoute = createRoute({
  ...manage,
  method: 'post',
  path: '/research/studies/{id}/export',
  summary: 'Ask for a research export (A35)',
  description:
    'The study’s sessions as CSV, one row per session and task, drafts marked `completed: false`. Pseudonyms only: no member, name or contact (rule 27); free text and incentives are left out. Queued at once (module `A35`, kind `research_sessions`). Audited `research.export`; the download `research.export.download`. XLSX and PDF wait for a library (GAP-MOD18-24).',
  request: {
    params: ResearchIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(ResearchExportSchema),
  },
  responses: {
    ...problemResponses(...POST_PROBLEMS),
    202: { description: 'The queued export.', content: body(AdminExportSchema) },
  },
});
