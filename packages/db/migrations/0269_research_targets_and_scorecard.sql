-- Migration 0269 (P-0954, TRX-729; MOD-18-API-06; coordinator, 24 Dec 2026).
--
-- 1. TRX-090 (decided; GAP-MOD18-10, its schema half): the usability round's per-task time target
--    and the two session observations [PP §18.1] get columns, so A35 can capture and export them.
--    The owner's question on accepted-risk findings (the other half of GAP-MOD18-10) stays open.
-- 2. v_research_summary, recreated (coordinator, 24 Dec 2026): the baseline view averaged each
--    session's SUS and trust once per task result of the session (a join with
--    research_task_results), and counted draft sessions, so any session in progress skewed the
--    scorecard. It now counts completed sessions only (completed_at set; rule 22 means each has a
--    result for every task), averages SUS and trust once per session, and rates task success over
--    those sessions' results. Same columns, names, types and order, so CREATE OR REPLACE keeps the
--    grants roles.sql gives it (app_readonly; app_api holds none since P-0601) and its readers
--    (usabilityScorecard, P-0596) keep working. Baseline body (0001), for the diff:
--
--      SELECT st.id AS study_id, st.code,
--             count(DISTINCT se.id) AS sessions,
--             round(avg(se.sus_score), 1) AS mean_sus,
--             st.target_sus,
--             round(avg(se.trust_score), 1) AS mean_trust,
--             st.target_trust,
--             round(avg(CASE WHEN tr.outcome = 'success' AND NOT tr.critical_error THEN 1.0 ELSE 0.0 END), 3) AS task_success_rate,
--             st.target_task_success
--      FROM research_studies st
--      LEFT JOIN research_sessions se ON se.study_id = st.id
--      LEFT JOIN research_task_results tr ON tr.session_id = se.id
--      GROUP BY st.id, st.code, st.target_sus, st.target_trust, st.target_task_success;

ALTER TABLE research_tasks
  ADD COLUMN target_time_s integer CHECK (target_time_s > 0);

ALTER TABLE research_sessions
  ADD COLUMN promise_check boolean,
  ADD COLUMN explains_spec boolean;

COMMENT ON COLUMN research_tasks.target_time_s IS
  'Time target for the task in seconds (TRX-090; PP §18.1: under 6 minutes for sign-up, 30 seconds for a spec). Null: no target.';
COMMENT ON COLUMN research_sessions.promise_check IS
  'The participant could state the promise ("one minute, then decide") after the session (TRX-090, PP §18.1). Null: not asked.';
COMMENT ON COLUMN research_sessions.explains_spec IS
  'The participant explained a spec unprompted (TRX-090, PP §18.1). Null: not observed.';

CREATE OR REPLACE VIEW v_research_summary AS
SELECT st.id AS study_id, st.code,
       (SELECT count(*) FROM research_sessions se
         WHERE se.study_id = st.id AND se.completed_at IS NOT NULL) AS sessions,
       (SELECT round(avg(se.sus_score), 1) FROM research_sessions se
         WHERE se.study_id = st.id AND se.completed_at IS NOT NULL) AS mean_sus,
       st.target_sus,
       (SELECT round(avg(se.trust_score), 1) FROM research_sessions se
         WHERE se.study_id = st.id AND se.completed_at IS NOT NULL) AS mean_trust,
       st.target_trust,
       (SELECT round(avg(CASE WHEN tr.outcome = 'success' AND NOT tr.critical_error THEN 1.0 ELSE 0.0 END), 3)
          FROM research_task_results tr JOIN research_sessions se ON se.id = tr.session_id
         WHERE se.study_id = st.id AND se.completed_at IS NOT NULL) AS task_success_rate,
       st.target_task_success
FROM research_studies st;

COMMENT ON VIEW v_research_summary IS
  'Usability test scorecard vs targets (SUS >= 80, trust >= 8, success >= 90%), over completed sessions: SUS and trust averaged once per session, task success over their results (migration 0269). Exportable from the admin console.';
