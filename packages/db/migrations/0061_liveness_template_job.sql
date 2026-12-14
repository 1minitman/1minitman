-- MOD-06-WRK-followup-liveness-template (P-0423, TRX-226). The job that follows a passed face
-- check (MOD-06 rule 10, TRX-199: only the worker reads face_templates).
--
-- liveness.template is fed by the worker's poller over liveness_sessions that passed and have no
-- face template at least as new as the pass (the API enqueues nothing), one job per session. It
-- stores the vendor's template reference sealed, links the member to accounts with the same face
-- fingerprint (identity_links, link_type face; a ban-retained match sends the session to manual
-- review), and matches the member's active photos and clips against the new template (rule 10 for
-- a mismatch). It takes a session id, so it cannot be run from the Jobs page; no cron.

INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
  ('liveness.template', 'on liveness pass',
   'Store the face template reference, link duplicate and ban-retained faces, re-match photos',
   'A12', false, false, true, 'P-0423, TRX-226', NULL)
ON CONFLICT (name) DO NOTHING;
