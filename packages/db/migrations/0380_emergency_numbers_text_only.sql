-- 0380 · P-1429 (TRX-1204; GAP-MOD15-08; coordinator, 1 Jan 2027): the website's emergency_numbers
-- setting holds text only.
-- Phase: contract (data); one stored value rewritten, no schema change.
--
-- TRX-022 makes `countries` the only source of a country's emergency number and its verification
-- (`emergency_number`, `emergency_number_verified_by`, `emergency_number_verified_at`, changed
-- through `config.markets`); the content export already carries both (0345). The seeded
-- `site_settings` row `emergency_numbers` (0001: NG, "112", verification null) still held a number,
-- and the setting's schema took one: since P-1429 the schema refuses `number`, `verified_by` and
-- `verified_at`, so each entry of the stored value loses those three keys here and keeps the rest
-- (`country`, `service`, `notes`). A value already without them is left as it is (no version bump).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (as for 0007, 0030, 0343): the
--     four-eyes trigger on site_settings (`trg_site_settings_approval`, key `emergency_numbers`)
--     would refuse this update. On a production database whose `app_environment` row says
--     production, run it before that row is set, or through an approved `site_settings.manage`
--     request; recorded in P-1429's entry for whoever sets up production.
--   * Safe to run a second time: the second run finds nothing to strip.
--   * Down: nothing to restore; the numbers live in `countries`.

UPDATE site_settings s
   SET value = (
         SELECT coalesce(jsonb_agg(e - 'number' - 'verified_by' - 'verified_at' ORDER BY n), '[]'::jsonb)
           FROM jsonb_array_elements(s.value) WITH ORDINALITY AS a (e, n)
       ),
       version = s.version + 1,
       updated_at = now()
 WHERE s.key = 'emergency_numbers'
   AND jsonb_typeof(s.value) = 'array'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(s.value) AS a (e)
                WHERE e ?| ARRAY['number', 'verified_by', 'verified_at']);
