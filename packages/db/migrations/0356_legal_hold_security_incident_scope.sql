-- 0356 · A legal hold may name a security incident (P-1324; TRX-1098; GAP-MOD17-14; coordinator,
-- 30 Dec 2026).
--
-- MOD-17 plan §3.1 keeps a security incident for 7 years. P-1324 adds a `security_incidents` part
-- to `retention.purge` that deletes an incident resolved (or in post-mortem) more than 7 years ago,
-- never one under a legal hold. A hold could not name an incident: the scope kind CHECK allowed
-- members, reports, conversations, contact submissions and job applications only. This widens it
-- by `security_incident`, as 0164 and 0314 widened it before; `has_legal_hold(kind, id)` is
-- generic and needs no change. Placing such a hold from the console (MOD-16's contract and its
-- picker) is the follow-up P-1325 (TRX-1099).
--
-- Run notes
--   * One CHECK widened; no data changes. Safe on a live database and to run a second time.
--   * Down: the CHECK without 'security_incident' (after releasing any such hold).

ALTER TABLE legal_holds
  DROP CONSTRAINT IF EXISTS legal_holds_scope_kind_check,
  ADD CONSTRAINT legal_holds_scope_kind_check
    CHECK (scope_kind IN ('user', 'report', 'conversation', 'contact_submission', 'job_application',
                          'security_incident'));
