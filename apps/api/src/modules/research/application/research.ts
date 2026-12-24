import type { z } from 'zod';
import type {
  ResearchFindingCreateSchema,
  ResearchFindingPatchSchema,
  ResearchFindingSchema,
  ResearchParticipantCreateSchema,
  ResearchParticipantPatchSchema,
  ResearchParticipantSchema,
  ResearchSessionCreateSchema,
  ResearchSessionPatchSchema,
  ResearchSessionSchema,
  ResearchStudyCreateSchema,
  ResearchStudyPatchSchema,
  ResearchStudySchema,
  ResearchSummarySchema,
  ResearchTaskCreateSchema,
  ResearchTaskPatchSchema,
  ResearchTaskResultSchema,
  ResearchTaskResultsPutSchema,
  ResearchTaskSchema,
} from '@1minitman/contracts';
import type { AuditContext, QueuedExportRow } from '../../admin-access';

// A35 research (MOD-18-API-06, P-0954; MOD-18 plan §4.1, rules 21–28). Reads of the studies and
// the scorecard need `analytics.read`; the rest `research.manage` (the `researcher` role holds
// both). Research data is pseudonymous: no row names or links a member (rule 27).

export const RESEARCH_MANAGE = 'research.manage';
export const ANALYTICS_READ = 'analytics.read';

export interface ResearchActor {
  context: AuditContext;
  adminId: string;
}

type Body<T extends z.ZodType> = Omit<z.output<T>, 'reason'>;

export type Study = z.output<typeof ResearchStudySchema>;
export type Task = z.output<typeof ResearchTaskSchema>;
export type Participant = z.output<typeof ResearchParticipantSchema>;
export type Session = z.output<typeof ResearchSessionSchema>;
export type TaskResult = z.output<typeof ResearchTaskResultSchema>;
export type Finding = z.output<typeof ResearchFindingSchema>;
export type Summary = z.output<typeof ResearchSummarySchema>;

export interface Research {
  studies(): Promise<Study[]>;
  study(id: string): Promise<Study>;
  createStudy(actor: ResearchActor, input: Body<typeof ResearchStudyCreateSchema>): Promise<Study>;
  updateStudy(
    actor: ResearchActor,
    id: string,
    input: Body<typeof ResearchStudyPatchSchema>,
  ): Promise<Study>;
  summary(id: string): Promise<Summary>;

  tasks(studyId: string): Promise<Task[]>;
  createTask(
    actor: ResearchActor,
    studyId: string,
    input: Body<typeof ResearchTaskCreateSchema>,
  ): Promise<Task>;
  updateTask(
    actor: ResearchActor,
    studyId: string,
    taskId: string,
    input: Body<typeof ResearchTaskPatchSchema>,
  ): Promise<Task>;

  participants(studyId: string): Promise<Participant[]>;
  createParticipant(
    actor: ResearchActor,
    input: Body<typeof ResearchParticipantCreateSchema>,
  ): Promise<Participant>;
  updateParticipant(
    actor: ResearchActor,
    id: string,
    input: Body<typeof ResearchParticipantPatchSchema>,
  ): Promise<Participant>;

  sessions(studyId: string): Promise<Session[]>;
  session(id: string): Promise<Session>;
  createSession(
    actor: ResearchActor,
    input: Body<typeof ResearchSessionCreateSchema>,
  ): Promise<Session>;
  updateSession(
    actor: ResearchActor,
    id: string,
    input: Body<typeof ResearchSessionPatchSchema>,
  ): Promise<Session>;
  putTaskResults(
    actor: ResearchActor,
    sessionId: string,
    input: Body<typeof ResearchTaskResultsPutSchema>,
  ): Promise<TaskResult[]>;

  findings(studyId: string): Promise<Finding[]>;
  createFinding(
    actor: ResearchActor,
    input: Body<typeof ResearchFindingCreateSchema>,
  ): Promise<Finding>;
  updateFinding(
    actor: ResearchActor,
    id: string,
    input: Body<typeof ResearchFindingPatchSchema>,
  ): Promise<Finding>;

  /** P-0963: queues the study's CSV (module `A35`, kind `research_sessions`). */
  queueExport(actor: ResearchActor, studyId: string, format: 'csv'): Promise<QueuedExportRow>;
}
