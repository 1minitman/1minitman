-- 0062 · MOD-07-DB-01 (P-0424; TRX-227, TRX-052): the config groups of the A24 tuning screen and
-- the three Spotlight schedule keys. Phase: expand; data only.
--
-- 1. GAP-MOD07-09 (settled by TRX-052, applied here): A24 lists every key in its group, but
--    `remote_config.group_key` was seeded only for a few keys ("examples seeded", [DDR B13]). Each
--    key takes the group of its prefix; a key that already has a group keeps it (`otp.%` stays
--    `otp`, `nickname.%` stays `nickname`, as 0018 set them). A prefix with no key today
--    (`login.%`, `verification.%`) matches nothing and is kept for keys added later by hand.
-- 2. GAP-MOD07-05 (accepted, TRX-227): the Spotlight rotation weekdays (OD-18: e.g. Mon, Wed,
--    Fri), the local peak window and the length of a turn get config keys for
--    `spotlight.schedule` (MOD-07-WRK-02). None is public (only the worker reads them). The peak
--    window and the turn length are seeded with no value (JSON null, "not set"): the owner
--    supplies both, and nothing is guessed.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse these rows (as for 0007).
--   * Safe to run a second time: the UPDATEs touch only keys with no group, and ON CONFLICT DO
--     NOTHING keeps any value an editor or the owner has already set.

-- 1. GAP-MOD07-09: groups by prefix.
UPDATE remote_config SET group_key = 'discovery' WHERE key LIKE 'discovery.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'intro' WHERE key LIKE 'intro.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'presence' WHERE key LIKE 'presence.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'presence' WHERE key LIKE 'nickname.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'presence' WHERE key LIKE 'media.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'safety' WHERE key LIKE 'safety.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'safety' WHERE key LIKE 'block.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'safety' WHERE key LIKE 'checkin.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'safety' WHERE key LIKE 'meetup.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'safety' WHERE key LIKE 'share_link.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'safety' WHERE key LIKE 'trusted_contacts.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'gold' WHERE key LIKE 'gold.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'groups' WHERE key LIKE 'groups.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'groups' WHERE key LIKE 'direct_spec.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'billing' WHERE key LIKE 'billing.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'billing' WHERE key LIKE 'lapse.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'billing' WHERE key LIKE 'deletion.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'billing' WHERE key LIKE 'export.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'verification' WHERE key LIKE 'verification.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'verification' WHERE key LIKE 'badge.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'auth' WHERE key LIKE 'auth.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'auth' WHERE key LIKE 'otp.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'auth' WHERE key LIKE 'login.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'notifications' WHERE key LIKE 'notifications.%' AND group_key IS NULL;

-- 2. GAP-MOD07-05: the Spotlight schedule keys.
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('spotlight.rotation_weekdays', '[1,3,5]', 'json', 'ISO weekdays of the Spotlight rotations', false, 'OD-18', 'spotlight'),
  ('spotlight.peak_window', 'null', 'json', 'Local start and end hour of the Spotlight window. Not set: owner to decide', false, 'TR §11', 'spotlight'),
  ('spotlight.turn_minutes', 'null', 'int', 'Length of one Spotlight turn. Not set: owner to decide', false, 'TR §11', 'spotlight')
ON CONFLICT (key) DO NOTHING;
