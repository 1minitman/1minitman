-- 0325 · P-1096 (TRX-870): the worker probes Redis. MOD-00 rate-limiting rule 5 ("the outage
-- raises an alert"): `vendor.health` sends Redis a PING each run and records it as a
-- vendor_health_checks row of vendor 'redis', which then raises `vendor.down` and
-- `vendor.recovered` like every probed vendor (P-1087, migration 0323).
--
-- Coordinator ruling (26 Dec 2026):
--   * vendor_health_checks.vendor's CHECK (baseline 0001, 14 vendors) also allows 'redis'.
--   * vendor_settings is not touched: Redis has no settings row, so the admin vendors page (which
--     reads vendor_settings and joins the checks to it) does not list it.
--
-- Run notes
--   * One CHECK replaced. The baseline's inline CHECK carries PostgreSQL's generated name
--     vendor_health_checks_vendor_check; it is dropped and added again under the same name, so a
--     second run changes nothing. The new list only adds a value: every existing row passes.
--   * Down: delete the 'redis' rows, then put back the baseline's list of 14.

ALTER TABLE vendor_health_checks DROP CONSTRAINT IF EXISTS vendor_health_checks_vendor_check;
ALTER TABLE vendor_health_checks ADD CONSTRAINT vendor_health_checks_vendor_check
  CHECK (vendor IN ('termii','twilio','whatsapp','resend','expo_push','flutterwave','stripe',
                    'revenuecat','liveness','daily','google_places','carrier','posthog','cloudflare',
                    'redis'));
