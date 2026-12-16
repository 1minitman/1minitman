-- 0202 · MOD-09-API-followup-urgent-report-notify (P-0651; TRX-432). Phase: expand; data only.
--
-- MOD-09 rule 2: a report whose reason must reach a human within the hour (report_reasons
-- .human_within_1h: harassment, a minor) notifies the safety desk on creation. The report row is
-- the outbox (coordinator, 17 Dec 2026): the worker job reports.urgent_notify, every minute,
-- takes the urgent, unresolved reports with no bell yet, oldest first in bounded batches, and
-- rings the bell of every active admin whose cases.read scope covers the report's case (a global
-- holder covers every case, and a report with no case reaches the global holders only), then
-- publishes the admin stream frame after its commit. This file adds the job
-- to the catalogue with its cron; it names no role and changes no table.
--
-- Safe to run a second time.

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron) VALUES
 ('reports.urgent_notify', 'every minute',
  'Notify the safety desk of each urgent report (reasons that need a human within the hour)',
  'A14', false, false, true, 'MOD-09 rule 2; TRX-432; P-0651', '* * * * *')
ON CONFLICT (name) DO NOTHING;
