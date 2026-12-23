-- 0259 · MOD-15-WRK-02b (P-0858; TRX-632), as ruled by api-coordinator on 23 Dec 2026. Phase:
-- expand; cron seeds and two config keys, no table change.
--
-- The three remaining MOD-15 jobs get their schedules (catalogued in the baseline with no cron, so
-- a fresh database never ran them, as P-0766 found):
--   * `stories.withdraw` every 15 minutes: a story a partner withdrew from goes offline within the
--     24-hour SLA (DN-18).
--   * `careers.close` hourly: a job past `closes_at` is archived (its JobPosting dropped).
--   * `applications.purge` daily at 02:30 UTC (after `media.expiry` at 02:00): applications past
--     their retention are deleted with their CV.
-- And the two retention lengths `careers.close` and `applications.purge` read (Q1, Q2):
--   * `careers.application_retention_months` (12): an application is kept this long after its job
--     closes ([SQL] `job_applications.retention_until`: "role close + 12 months").
--   * `careers.future_roles_retention_months` (24): the same for an applicant who consented to be
--     considered for future roles. PROPOSED VALUE: the owner's or legal's period is GAP-MOD15-29,
--     which blocks only that branch of the purge in production (DN-15 is not in the repo).
-- Both server-only, admin-editable within 1 to 120 months.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new rows (as for 0007).
--   * Safe to run a second time (cron only where none is set; DO NOTHING on conflict).
--   * Down: UPDATE worker_jobs SET cron = NULL WHERE name IN ('stories.withdraw', 'careers.close',
--     'applications.purge'); DELETE FROM remote_config WHERE key IN
--     ('careers.application_retention_months', 'careers.future_roles_retention_months').

UPDATE worker_jobs SET cron = '*/15 * * * *' WHERE name = 'stories.withdraw' AND cron IS NULL;
UPDATE worker_jobs SET cron = '0 * * * *' WHERE name = 'careers.close' AND cron IS NULL;
UPDATE worker_jobs SET cron = '30 2 * * *' WHERE name = 'applications.purge' AND cron IS NULL;

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('careers.application_retention_months', '12', 'int',
   'Months a job application is kept after its job closes; then applications.purge deletes it with its CV',
   false, 'TRX-632; P-0858; [SQL] job_applications.retention_until', 1, 120, 'months', 'cms'),
  ('careers.future_roles_retention_months', '24', 'int',
   'Months an application whose applicant consented to future roles is kept after its job closes. Proposed value: the owner''s period is GAP-MOD15-29',
   false, 'TRX-632; P-0858; DN-15; GAP-MOD15-29', 1, 120, 'months', 'cms')
ON CONFLICT (key) DO NOTHING;
