-- 0205 · MOD-17-API-05 (P-0656; TRX-437). Phase: expand; data only.
--
-- Seed correction: the incidents register's writes need a fresh step-up (MOD-17 plan §4.1, the
-- "S" flag on POST and PATCH /network/incidents; coordinator, 17 Dec 2026), but the baseline
-- seeded `security.incidents` with requires_reauth false. The admin guard takes the step-up from
-- the permission's flags, so the flag is set here. It only tightens access. It names no role.
--
-- Safe to run a second time.

UPDATE admin_permissions SET requires_reauth = true
 WHERE key = 'security.incidents' AND NOT requires_reauth;
