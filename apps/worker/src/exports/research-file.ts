import { createHash } from 'node:crypto';
import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { csvHead, csvRow } from './billing-file';

// The A35 research export (MOD-18-API-06b, P-0963; TRX-738; MOD-18 rule 27; coordinator, 24 Dec
// 2026): a study's sessions as CSV, one row per session and task, drafts included with
// `completed` false. Participants appear by pseudonym only; no research table holds a member id,
// name, phone or address, so none can appear. Free text (session comments, result notes) and the
// incentive and consent columns are left out. Every text cell gets the formula guard (TRX-118,
// `csvRow`): task titles and device models are typed by admins.

export const RESEARCH_MODULE = 'A35';
export const RESEARCH_KIND = 'research_sessions';

export const RESEARCH_EXPORT_COLUMNS = [
  'study_code',
  'pseudonym',
  'age_band',
  'gender',
  'device_model',
  'network',
  'session_started_at',
  'completed',
  'sus_score',
  'trust_score',
  'promise_check',
  'explains_spec',
  'task_no',
  'task_title',
  'target_time_s',
  'outcome',
  'critical_error',
  'time_on_task_s',
  'error_count',
] as const;

export const researchExportKey = (exportId: string) => `research/${exportId}.csv`;

/**
 * Every session of the study against every task of the study, in pseudonym and task order; a task
 * without a result (a draft, or a task added later) has empty result cells.
 */
export const researchQuery = (studyId: string) => sql`
  SELECT st.code AS study_code, p.pseudonym, p.age_band, p.gender::text AS gender,
         p.device_model, p.network,
         to_char(se.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS session_started_at,
         (se.completed_at IS NOT NULL)::text AS completed,
         se.sus_score::text AS sus_score, se.trust_score::text AS trust_score,
         se.promise_check::text AS promise_check, se.explains_spec::text AS explains_spec,
         t.task_no::text AS task_no, t.title AS task_title, t.target_time_s::text AS target_time_s,
         r.outcome::text AS outcome, r.critical_error::text AS critical_error,
         r.time_on_task_s::text AS time_on_task_s, r.error_count::text AS error_count
    FROM research_sessions se
    JOIN research_studies st ON st.id = se.study_id
    JOIN research_participants p ON p.id = se.participant_id
    JOIN research_tasks t ON t.study_id = se.study_id
    LEFT JOIN research_task_results r ON r.session_id = se.id AND r.task_id = t.id
   WHERE se.study_id = ${studyId}::uuid
   ORDER BY p.pseudonym, se.started_at, t.task_no`;

/** Writes the file, hashing as it goes. Returns the row count, size and SHA-256. */
export const writeResearchFile = async (database: Database, path: string, studyId: string) => {
  const hash = createHash('sha256');
  const sink = Bun.file(path).writer();
  let bytes = 0;
  const write = (text: string) => {
    const chunk = Buffer.from(text, 'utf8');
    hash.update(chunk);
    bytes += chunk.byteLength;
    void sink.write(chunk);
  };
  let rows: Record<string, string>[];
  try {
    write(csvHead(RESEARCH_EXPORT_COLUMNS));
    rows = await database.db.execute<Record<string, string>>(researchQuery(studyId));
    for (const row of rows) write(csvRow(RESEARCH_EXPORT_COLUMNS, row));
  } finally {
    await sink.end();
  }
  return { rowCount: rows.length, bytes, sha256: hash.digest('hex') };
};
