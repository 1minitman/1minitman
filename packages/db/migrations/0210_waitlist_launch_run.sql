-- 0210 · MOD-15-API-08b (P-0645; TRX-428; MOD-15 plan §4.2 `POST /cms/waitlist/notify-launch`,
-- TR §11 `waitlist.notify_launch` "on approval"; TRX-181; api-coordinator 16 Dec 2026).
-- Phase: expand. The launch message's run is filed by the executor of its approval, as a
-- `job_run_requests` row with parameters (the city and the approval), and the worker refuses a
-- request for a job it may not run on demand. So `waitlist.notify_launch` may now be run on
-- demand. The Jobs page still cannot run it: a job with run parameters (`JOB_RUN_PARAMS`, TRX-181)
-- is refused there, and the worker refuses parameters that do not parse. Before sending anything
-- the worker checks that the parameters name an executed `waitlist.launch_notify` approval for
-- that very city, and refuses otherwise.
--
-- Nothing else here (coordinator): no invite template (W09, GAP-MOD15-15, MOD-11's to seed once the
-- owner approves the wording) and no `waitlist.invite_valid_days` (GAP-MOD15-11, TRX-101); the
-- admin API and the worker already hold the CMS tables (roles.sql).
--   * Safe on a live database: one catalogue row changed.
--   * Safe to run a second time: the UPDATE is guarded.
--   * Down: set run_now_allowed back to false.

UPDATE worker_jobs
   SET run_now_allowed = true,
       description = 'Queue the "now open" message (W02) to confirmed entries of a city that went live; filed only by its approval (P-0645)'
 WHERE name = 'waitlist.notify_launch' AND run_now_allowed = false;
