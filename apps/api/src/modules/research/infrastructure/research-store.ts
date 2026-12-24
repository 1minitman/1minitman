import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { adminExports } from '@1minitman/db/schema';
import { EXPORT_COLUMNS, withAuditedAdminTx, type QueuedExportRow } from '../../admin-access';
import type {
  Finding,
  Participant,
  Research,
  ResearchActor,
  Session,
  Study,
  Summary,
  Task,
  TaskResult,
} from '../application/research';

// A35 research on PostgreSQL (MOD-18-API-06, P-0954; rules 21–28). Every write is one audited
// admin transaction; reads run on the admin pool. Rule 21 (ten SUS answers or none, each 1–5;
// trust 0–10) is the contract's and the table's CHECK; rule 23 (the SUS score) is the generated
// column, never written here; rule 24 (task success) and the scorecard are `v_research_summary`
// (migration 0269) and the per-task query below; rule 26 is checked here before the table's
// CHECK; rule 28 (one session per participant per study) is the table's UNIQUE, a 409 here.

const rows = async <T>(tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as T[];
const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const num = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

/** The SQLSTATE anywhere in the cause chain (Drizzle wraps the driver's error). */
const sqlStateOf = (error: unknown): string | undefined => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
};

/** A unique key the request repeats (a code, task number, pseudonym or second session): 409. */
const duplicates = async <T>(write: () => Promise<T>): Promise<T> => {
  try {
    return await write();
  } catch (error) {
    if (sqlStateOf(error) === '23505') throw new ProblemError('duplicate');
    throw error;
  }
};

const notFound = (): never => {
  throw new ProblemError('not_found');
};
const invalid = (path: string, code: 'not_allowed' | 'required', message: string): never => {
  throw new ProblemError('validation', { errors: [{ path, code, message }] });
};

/** A `SET` list from the given fields, `undefined` left out. */
const setOf = (fields: Record<string, SQL | undefined>): SQL[] =>
  Object.entries(fields).flatMap(([column, value]) =>
    value === undefined ? [] : [sql`${sql.identifier(column)} = ${value}`],
  );
const val = (value: unknown): SQL | undefined => (value === undefined ? undefined : sql`${value}`);

// ---- reads

type StudyRow = Omit<Study, 'target_sus' | 'target_trust' | 'target_task_success'> & {
  target_sus: string;
  target_trust: string;
  target_task_success: string;
};
const STUDY = sql`
  SELECT id::text AS id, code, name, city_id, method, starts_on::text AS starts_on,
         ends_on::text AS ends_on, target_sus::text AS target_sus,
         target_trust::text AS target_trust, target_task_success::text AS target_task_success,
         target_sessions, status, ${iso(sql`created_at`)} AS created_at
    FROM research_studies`;
const studyView = (r: StudyRow): Study => ({
  ...r,
  target_sus: Number(r.target_sus),
  target_trust: Number(r.target_trust),
  target_task_success: Number(r.target_task_success),
});
const loadStudy = async (tx: Tx | Database['db'], id: string, lock = false): Promise<Study> => {
  const [row] = await rows<StudyRow>(
    tx,
    sql`${STUDY} WHERE id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  return row ? studyView(row) : notFound();
};

const TASK = sql`
  SELECT id::text AS id, study_id::text AS study_id, task_no, title, start_screen, end_screen,
         success_criteria, target_time_s
    FROM research_tasks`;

const PARTICIPANT = sql`
  SELECT id::text AS id, study_id::text AS study_id, pseudonym, age_band, gender::text AS gender,
         device_model, network, ${iso(sql`consent_signed_at`)} AS consent_signed_at,
         incentive_minor, incentive_currency, ${iso(sql`incentive_paid_at`)} AS incentive_paid_at
    FROM research_participants`;
type ParticipantRow = Omit<Participant, 'incentive_minor'> & { incentive_minor: unknown };
const participantView = (r: ParticipantRow): Participant => ({
  ...r,
  incentive_minor: num(r.incentive_minor),
});

type SessionRow = Omit<Session, 'sus_score' | 'sus_responses'> & {
  sus_score: string | null;
  sus_responses: number[] | null;
};
const SESSION = sql`
  SELECT id::text AS id, study_id::text AS study_id, participant_id::text AS participant_id,
         moderator_admin_id::text AS moderator_admin_id, app_build,
         ${iso(sql`started_at`)} AS started_at, ${iso(sql`ended_at`)} AS ended_at,
         sus_responses, sus_score::text AS sus_score, trust_score, comments, promise_check,
         explains_spec, draft, ${iso(sql`completed_at`)} AS completed_at
    FROM research_sessions`;
const sessionView = (r: SessionRow): Session => ({
  ...r,
  sus_responses: r.sus_responses ? r.sus_responses.map(Number) : null,
  sus_score: num(r.sus_score),
});
const loadSession = async (tx: Tx | Database['db'], id: string, lock = false): Promise<Session> => {
  const [row] = await rows<SessionRow>(
    tx,
    sql`${SESSION} WHERE id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  return row ? sessionView(row) : notFound();
};

const RESULT = sql`
  SELECT task_id::text AS task_id, outcome::text AS outcome, critical_error, time_on_task_s,
         error_count, notes
    FROM research_task_results`;

const FINDING = sql`
  SELECT id::text AS id, study_id::text AS study_id, theme, severity, mentioned_by, screen_codes,
         status, fixed_in_version, risk_accepted_by::text AS risk_accepted_by,
         ${iso(sql`risk_accepted_at`)} AS risk_accepted_at, risk_note,
         ${iso(sql`created_at`)} AS created_at
    FROM research_findings`;
const loadFinding = async (tx: Tx | Database['db'], id: string, lock = false): Promise<Finding> => {
  const [row] = await rows<Finding>(
    tx,
    sql`${FINDING} WHERE id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  return row ?? notFound();
};

/** Audit fields that hold no personal data: ids, codes, counts, states, targets. */
const PLAIN = [
  'id',
  'code',
  'city_id',
  'method',
  'starts_on',
  'ends_on',
  'target_sus',
  'target_trust',
  'target_task_success',
  'target_sessions',
  'status',
  'study_id',
  'task_no',
  'target_time_s',
  'pseudonym',
  'age_band',
  'network',
  'participant_id',
  'completed_at',
  'promise_check',
  'explains_spec',
  'trust_score',
  'sus_responses',
  'task_ids',
  'severity',
  'mentioned_by',
  'risk_accepted_at',
] as const;

// ---- the store

export const postgresResearch = (database: Database): Research => {
  const audited = <T>(actor: ResearchActor, fn: (tx: Tx, audit: AuditFn) => Promise<T>) =>
    duplicates(() => withAuditedAdminTx(database, actor.context, fn));
  type AuditFn = Parameters<Parameters<typeof withAuditedAdminTx>[2]>[1];
  const db = database.db;

  return {
    // -- studies
    studies: async () =>
      (await rows<StudyRow>(db, sql`${STUDY} ORDER BY created_at DESC, id DESC`)).map(studyView),

    study: (id) => loadStudy(db, id),

    createStudy: (actor, input) =>
      audited(actor, async (tx, audit) => {
        const [made] = await rows<{ id: string }>(
          tx,
          sql`INSERT INTO research_studies (code, name, city_id, method, starts_on, ends_on,
                                            target_sus, target_trust, target_task_success,
                                            target_sessions, created_by)
              VALUES (${input.code}, ${input.name}, ${input.city_id ?? null},
                      ${input.method ?? 'moderated_think_aloud'}, ${input.starts_on ?? null},
                      ${input.ends_on ?? null}, ${input.target_sus ?? 80},
                      ${input.target_trust ?? 8}, ${input.target_task_success ?? 0.9},
                      ${input.target_sessions ?? null}, ${actor.adminId}::uuid)
              RETURNING id::text AS id`,
        );
        const after = await loadStudy(tx, made!.id);
        await audit({
          action: 'research.study.create',
          targetType: 'research_study',
          targetId: after.id,
          before: null,
          after,
          plain: PLAIN,
        });
        return after;
      }),

    updateStudy: (actor, id, input) =>
      audited(actor, async (tx, audit) => {
        const before = await loadStudy(tx, id, true);
        const set = setOf({
          name: val(input.name),
          city_id: val(input.city_id),
          method: val(input.method),
          starts_on: val(input.starts_on),
          ends_on: val(input.ends_on),
          target_sus: val(input.target_sus),
          target_trust: val(input.target_trust),
          target_task_success: val(input.target_task_success),
          target_sessions: val(input.target_sessions),
          status: val(input.status),
        });
        if (set.length > 0) {
          await tx.execute(
            sql`UPDATE research_studies SET ${sql.join(set, sql`, `)} WHERE id = ${id}::uuid`,
          );
        }
        const after = await loadStudy(tx, id);
        await audit({
          action: 'research.study.update',
          targetType: 'research_study',
          targetId: id,
          before,
          after,
          plain: PLAIN,
        });
        return after;
      }),

    summary: async (id) => {
      const study = await loadStudy(db, id);
      const [s] = await rows<Record<string, unknown>>(
        db,
        sql`SELECT sessions, mean_sus::text AS mean_sus, mean_trust::text AS mean_trust,
                   task_success_rate::text AS task_success_rate
              FROM v_research_summary WHERE study_id = ${id}::uuid`,
      );
      // Rule 24 per task, over completed sessions as the view counts them (migration 0269).
      const perTask = await rows<Record<string, unknown>>(
        db,
        sql`SELECT t.task_no, t.title, t.target_time_s,
                   count(r.session_id) AS attempts,
                   count(r.session_id) FILTER (WHERE r.outcome = 'success' AND NOT r.critical_error)
                     AS successes,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY r.time_on_task_s)
                     FILTER (WHERE r.time_on_task_s IS NOT NULL) AS median_time_s
              FROM research_tasks t
              LEFT JOIN research_task_results r
                     ON r.task_id = t.id
                    AND r.session_id IN (SELECT se.id FROM research_sessions se
                                          WHERE se.study_id = t.study_id
                                            AND se.completed_at IS NOT NULL)
             WHERE t.study_id = ${id}::uuid
             GROUP BY t.task_no, t.title, t.target_time_s ORDER BY t.task_no`,
      );
      const [obs] = await rows<Record<string, unknown>>(
        db,
        sql`SELECT count(*) FILTER (WHERE promise_check) AS pc_yes,
                   count(*) FILTER (WHERE NOT promise_check) AS pc_no,
                   count(*) FILTER (WHERE promise_check IS NULL) AS pc_unknown,
                   count(*) FILTER (WHERE explains_spec) AS es_yes,
                   count(*) FILTER (WHERE NOT explains_spec) AS es_no,
                   count(*) FILTER (WHERE explains_spec IS NULL) AS es_unknown
              FROM research_sessions WHERE study_id = ${id}::uuid AND completed_at IS NOT NULL`,
      );
      // Rule 25: a finding raised by 3 or more people and not fixed fails the bar. The owner decides
      // whether an accepted-risk `wont_fix` one does (GAP-MOD18-10): both readings, neither chosen.
      const raised = await rows<{
        id: string;
        theme: string;
        mentioned_by: number;
        status: string;
        risk_accepted_at: string | null;
      }>(
        db,
        sql`SELECT id::text AS id, theme, mentioned_by, status,
                   ${iso(sql`risk_accepted_at`)} AS risk_accepted_at
              FROM research_findings
             WHERE study_id = ${id}::uuid AND mentioned_by >= 3 AND status <> 'fixed'
             ORDER BY mentioned_by DESC, id`,
      );
      const accepted = raised.filter((f) => f.status === 'wont_fix' && f.risk_accepted_at !== null);
      const sessions = Number(s?.sessions ?? 0);
      const meanSus = num(s?.mean_sus);
      const meanTrust = num(s?.mean_trust);
      const success = num(s?.task_success_rate);
      const met = (value: number | null, target: number) =>
        value === null ? null : value >= target;
      const summary: Summary = {
        study_id: study.id,
        code: study.code,
        sessions,
        target_sessions: study.target_sessions,
        mean_sus: meanSus,
        target_sus: study.target_sus,
        mean_trust: meanTrust,
        target_trust: study.target_trust,
        task_success_rate: success,
        target_task_success: study.target_task_success,
        met: {
          sus: met(meanSus, study.target_sus),
          trust: met(meanTrust, study.target_trust),
          task_success: met(success, study.target_task_success),
          sessions: study.target_sessions === null ? null : sessions >= study.target_sessions,
        },
        per_task: perTask.map((t) => {
          const attempts = Number(t.attempts);
          const successes = Number(t.successes);
          return {
            task_no: Number(t.task_no),
            title: String(t.title),
            attempts,
            successes,
            success_rate: attempts === 0 ? null : Math.round((successes / attempts) * 1000) / 1000,
            median_time_s: num(t.median_time_s),
            target_time_s: num(t.target_time_s),
          };
        }),
        observations: {
          promise_check: {
            yes: Number(obs?.pc_yes ?? 0),
            no: Number(obs?.pc_no ?? 0),
            unknown: Number(obs?.pc_unknown ?? 0),
          },
          explains_spec: {
            yes: Number(obs?.es_yes ?? 0),
            no: Number(obs?.es_no ?? 0),
            unknown: Number(obs?.es_unknown ?? 0),
          },
        },
        pass_bar_strict: raised.length === 0,
        pass_bar_with_accepted_risk: raised.length === accepted.length,
        accepted_risk_findings: accepted.map((f) => ({
          id: f.id,
          theme: f.theme,
          mentioned_by: Number(f.mentioned_by),
          risk_accepted_at: f.risk_accepted_at!,
        })),
      };
      return summary;
    },

    // -- tasks
    tasks: async (studyId) => {
      await loadStudy(db, studyId);
      return rows<Task>(db, sql`${TASK} WHERE study_id = ${studyId}::uuid ORDER BY task_no`);
    },

    createTask: (actor, studyId, input) =>
      audited(actor, async (tx, audit) => {
        await loadStudy(tx, studyId, true);
        const [after] = await rows<Task>(
          tx,
          sql`WITH made AS (
                INSERT INTO research_tasks (study_id, task_no, title, start_screen, end_screen,
                                            success_criteria, target_time_s)
                VALUES (${studyId}::uuid, ${input.task_no}, ${input.title},
                        ${input.start_screen ?? null}, ${input.end_screen ?? null},
                        ${input.success_criteria}, ${input.target_time_s ?? null})
                RETURNING *)
              SELECT id::text AS id, study_id::text AS study_id, task_no, title, start_screen,
                     end_screen, success_criteria, target_time_s FROM made`,
        );
        await audit({
          action: 'research.study.update',
          targetType: 'research_study',
          targetId: studyId,
          before: null,
          after: after!,
          plain: PLAIN,
        });
        return after!;
      }),

    updateTask: (actor, studyId, taskId, input) =>
      audited(actor, async (tx, audit) => {
        const where = sql`WHERE id = ${taskId}::uuid AND study_id = ${studyId}::uuid`;
        const [before] = await rows<Task>(tx, sql`${TASK} ${where} FOR UPDATE`);
        if (!before) notFound();
        const set = setOf({
          title: val(input.title),
          start_screen: val(input.start_screen),
          end_screen: val(input.end_screen),
          success_criteria: val(input.success_criteria),
          target_time_s: val(input.target_time_s),
        });
        if (set.length > 0) {
          await tx.execute(sql`UPDATE research_tasks SET ${sql.join(set, sql`, `)} ${where}`);
        }
        const [after] = await rows<Task>(tx, sql`${TASK} ${where}`);
        await audit({
          action: 'research.study.update',
          targetType: 'research_study',
          targetId: studyId,
          before: before!,
          after: after!,
          plain: PLAIN,
        });
        return after!;
      }),

    // -- participants
    participants: async (studyId) => {
      await loadStudy(db, studyId);
      return (
        await rows<ParticipantRow>(
          db,
          sql`${PARTICIPANT} WHERE study_id = ${studyId}::uuid ORDER BY pseudonym`,
        )
      ).map(participantView);
    },

    createParticipant: (actor, input) =>
      audited(actor, async (tx, audit) => {
        await loadStudy(tx, input.study_id, true);
        const [made] = await rows<{ id: string }>(
          tx,
          sql`INSERT INTO research_participants (study_id, pseudonym, age_band, gender,
                                                 device_model, network, consent_signed_at,
                                                 incentive_minor, incentive_currency,
                                                 incentive_paid_at)
              VALUES (${input.study_id}::uuid, ${input.pseudonym}, ${input.age_band ?? null},
                      ${input.gender ?? null}::gender_t, ${input.device_model ?? null},
                      ${input.network ?? null}, ${input.consent_signed_at ?? null},
                      ${input.incentive_minor ?? null}, ${input.incentive_currency ?? null},
                      ${input.incentive_paid_at ?? null})
              RETURNING id::text AS id`,
        );
        const [after] = await rows<ParticipantRow>(
          tx,
          sql`${PARTICIPANT} WHERE id = ${made!.id}::uuid`,
        );
        const view = participantView(after!);
        await audit({
          action: 'research.participant.create',
          targetType: 'research_participant',
          targetId: view.id,
          before: null,
          after: view,
          plain: PLAIN,
        });
        return view;
      }),

    updateParticipant: (actor, id, input) =>
      audited(actor, async (tx, audit) => {
        const [found] = await rows<ParticipantRow>(
          tx,
          sql`${PARTICIPANT} WHERE id = ${id}::uuid FOR UPDATE`,
        );
        if (!found) notFound();
        const before = participantView(found!);
        const set = setOf({
          age_band: val(input.age_band),
          gender: input.gender === undefined ? undefined : sql`${input.gender}::gender_t`,
          device_model: val(input.device_model),
          network: val(input.network),
          consent_signed_at: val(input.consent_signed_at),
          incentive_minor: val(input.incentive_minor),
          incentive_currency: val(input.incentive_currency),
          incentive_paid_at: val(input.incentive_paid_at),
        });
        if (set.length > 0) {
          await tx.execute(
            sql`UPDATE research_participants SET ${sql.join(set, sql`, `)} WHERE id = ${id}::uuid`,
          );
        }
        const [row] = await rows<ParticipantRow>(tx, sql`${PARTICIPANT} WHERE id = ${id}::uuid`);
        const after = participantView(row!);
        await audit({
          action: 'research.participant.update',
          targetType: 'research_participant',
          targetId: id,
          before,
          after,
          plain: PLAIN,
        });
        return after;
      }),

    // -- sessions
    sessions: async (studyId) => {
      await loadStudy(db, studyId);
      return (
        await rows<SessionRow>(
          db,
          sql`${SESSION} WHERE study_id = ${studyId}::uuid ORDER BY started_at, id`,
        )
      ).map(sessionView);
    },

    session: (id) => loadSession(db, id),

    createSession: (actor, input) =>
      audited(actor, async (tx, audit) => {
        await loadStudy(tx, input.study_id, true);
        const [participant] = await rows<{ study_id: string }>(
          tx,
          sql`SELECT study_id::text AS study_id FROM research_participants
               WHERE id = ${input.participant_id}::uuid`,
        );
        if (participant?.study_id !== input.study_id) {
          invalid('participant_id', 'not_allowed', 'The participant is not in this study.');
        }
        const [made] = await rows<{ id: string }>(
          tx,
          sql`INSERT INTO research_sessions (study_id, participant_id, moderator_admin_id,
                                             app_build, started_at)
              VALUES (${input.study_id}::uuid, ${input.participant_id}::uuid,
                      ${actor.adminId}::uuid, ${input.app_build ?? null}, ${input.started_at})
              RETURNING id::text AS id`,
        );
        const after = await loadSession(tx, made!.id);
        await audit({
          action: 'research.session.create',
          targetType: 'research_session',
          targetId: after.id,
          before: null,
          after,
          plain: PLAIN,
        });
        return after;
      }),

    updateSession: (actor, id, input) =>
      audited(actor, async (tx, audit) => {
        const before = await loadSession(tx, id, true);
        if (before.completed_at !== null) {
          throw new ProblemError('illegal_state', { detail: 'A completed session is final.' });
        }
        const { complete, sus_responses: sus, draft, ...rest } = input;
        const set = setOf({
          draft:
            draft === undefined
              ? undefined
              : sql`${draft === null ? null : JSON.stringify(draft)}::jsonb`,
          // Rule 21: the ten answers together or none; the contract and the CHECK hold the bounds.
          sus_responses:
            sus === undefined
              ? undefined
              : sus === null
                ? sql`NULL`
                : sql`${`{${sus.join(',')}}`}::smallint[]`,
          trust_score: val(rest.trust_score),
          comments: val(rest.comments),
          promise_check: val(rest.promise_check),
          explains_spec: val(rest.explains_spec),
          ended_at: val(rest.ended_at),
        });
        if (complete) {
          // Rule 22: every task of the study has a result before the session is completed.
          const [gap] = await rows<{ missing: string }>(
            tx,
            sql`SELECT count(*) AS missing FROM research_tasks t
                 WHERE t.study_id = ${before.study_id}::uuid
                   AND NOT EXISTS (SELECT 1 FROM research_task_results r
                                    WHERE r.session_id = ${id}::uuid AND r.task_id = t.id)`,
          );
          if (Number(gap?.missing ?? 0) > 0) {
            throw new ProblemError('illegal_state', {
              detail: 'Every task of the study needs a result before the session is completed.',
            });
          }
          set.push(sql`completed_at = now()`);
        }
        if (set.length > 0) {
          await tx.execute(
            sql`UPDATE research_sessions SET ${sql.join(set, sql`, `)} WHERE id = ${id}::uuid`,
          );
        }
        const after = await loadSession(tx, id);
        await audit({
          action: complete ? 'research.session.complete' : 'research.session.update',
          targetType: 'research_session',
          targetId: id,
          before,
          after,
          plain: PLAIN,
        });
        return after;
      }),

    putTaskResults: (actor, sessionId, input) =>
      audited(actor, async (tx, audit) => {
        const session = await loadSession(tx, sessionId, true);
        if (session.completed_at !== null) {
          throw new ProblemError('illegal_state', { detail: 'A completed session is final.' });
        }
        const tasks = new Set(
          (
            await rows<{ id: string }>(
              tx,
              sql`SELECT id::text AS id FROM research_tasks WHERE study_id = ${session.study_id}::uuid`,
            )
          ).map((t) => t.id),
        );
        const seen = new Set<string>();
        input.results.forEach((result, i) => {
          if (!tasks.has(result.task_id)) {
            invalid(`results.${i}.task_id`, 'not_allowed', 'Not a task of this study.');
          }
          if (seen.has(result.task_id)) {
            invalid(`results.${i}.task_id`, 'not_allowed', 'One result per task.');
          }
          seen.add(result.task_id);
        });
        const before = await rows<TaskResult>(
          tx,
          sql`${RESULT} WHERE session_id = ${sessionId}::uuid ORDER BY task_id`,
        );
        await tx.execute(
          sql`DELETE FROM research_task_results WHERE session_id = ${sessionId}::uuid`,
        );
        for (const r of input.results) {
          await tx.execute(sql`
            INSERT INTO research_task_results (session_id, task_id, outcome, critical_error,
                                               time_on_task_s, error_count, notes)
            VALUES (${sessionId}::uuid, ${r.task_id}::uuid, ${r.outcome}::task_outcome_t,
                    ${r.critical_error ?? false}, ${r.time_on_task_s ?? null},
                    ${r.error_count ?? 0}, ${r.notes ?? null})`);
        }
        const after = await rows<TaskResult>(
          tx,
          sql`${RESULT} WHERE session_id = ${sessionId}::uuid ORDER BY task_id`,
        );
        await audit({
          action: 'research.session.update',
          targetType: 'research_session',
          targetId: sessionId,
          before: { task_ids: before.map((r) => r.task_id) },
          after: { task_ids: after.map((r) => r.task_id) },
          plain: PLAIN,
        });
        return after;
      }),

    // -- findings
    findings: async (studyId) => {
      await loadStudy(db, studyId);
      return rows<Finding>(
        db,
        sql`${FINDING} WHERE study_id = ${studyId}::uuid ORDER BY mentioned_by DESC, created_at, id`,
      );
    },

    createFinding: (actor, input) =>
      audited(actor, async (tx, audit) => {
        await loadStudy(tx, input.study_id, true);
        const [made] = await rows<{ id: string }>(
          tx,
          sql`INSERT INTO research_findings (study_id, theme, severity, mentioned_by, screen_codes)
              VALUES (${input.study_id}::uuid, ${input.theme}, ${input.severity},
                      ${input.mentioned_by ?? 1},
                      ${`{${(input.screen_codes ?? []).map((c) => JSON.stringify(c)).join(',')}}`}::text[])
              RETURNING id::text AS id`,
        );
        const after = await loadFinding(tx, made!.id);
        await audit({
          action: 'research.finding.create',
          targetType: 'research_finding',
          targetId: after.id,
          before: null,
          after,
          plain: PLAIN,
        });
        return after;
      }),

    updateFinding: (actor, id, input) =>
      audited(actor, async (tx, audit) => {
        const before = await loadFinding(tx, id, true);
        const status = input.status ?? before.status;
        // Rule 26: risk is accepted on a `wont_fix` finding only; leaving `wont_fix` clears it.
        if (input.accept_risk === true && status !== 'wont_fix') {
          invalid(
            'accept_risk',
            'not_allowed',
            'Only a finding that will not be fixed takes accepted risk.',
          );
        }
        const clear = input.accept_risk === false || status !== 'wont_fix';
        const set = setOf({
          theme: val(input.theme),
          severity: val(input.severity),
          mentioned_by: val(input.mentioned_by),
          screen_codes:
            input.screen_codes === undefined
              ? undefined
              : sql`${`{${input.screen_codes.map((c) => JSON.stringify(c)).join(',')}}`}::text[]`,
          status: val(input.status),
          fixed_in_version: val(input.fixed_in_version),
          risk_note: clear && input.accept_risk !== true ? sql`NULL` : val(input.risk_note),
          risk_accepted_by:
            input.accept_risk === true
              ? sql`${actor.adminId}::uuid`
              : clear
                ? sql`NULL`
                : undefined,
          risk_accepted_at: input.accept_risk === true ? sql`now()` : clear ? sql`NULL` : undefined,
        });
        if (set.length > 0) {
          await tx.execute(
            sql`UPDATE research_findings SET ${sql.join(set, sql`, `)} WHERE id = ${id}::uuid`,
          );
        }
        const after = await loadFinding(tx, id);
        await audit({
          action: 'research.finding.update',
          targetType: 'research_finding',
          targetId: id,
          before,
          after,
          plain: PLAIN,
        });
        return after;
      }),

    // -- the export (P-0963): pseudonymous rows, a reason, no approval (plan §4.1)
    queueExport: (actor, studyId, format) =>
      audited(actor, async (tx, audit) => {
        await loadStudy(tx, studyId);
        const filters = { study_id: studyId };
        const [row] = await tx
          .insert(adminExports)
          .values({
            requestedBy: actor.adminId,
            permissionKey: 'research.manage',
            module: 'A35',
            kind: 'research_sessions',
            filters,
            format,
          })
          .returning(EXPORT_COLUMNS);
        if (!row) throw new Error('admin_exports insert returned no row');
        await audit({
          action: 'research.export',
          targetType: 'admin_export',
          targetId: row.id,
          before: null,
          after: { ...filters, format },
          plain: ['study_id', 'format'],
        });
        return row as QueuedExportRow;
      }),
  };
};
