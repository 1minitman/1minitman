-- 0065 · MOD-07-DB-followup-config-groups (P-0426; GAP-MOD07-11, decided by the coordinator on
-- 12 Dec 2026): the config keys that 0062's prefix map (GAP-MOD07-09) left without a group. A24
-- lists every key in its group, so each of the remaining 15 prefixes, and `profile.%`, takes the
-- group decided for it. A key that already has a group keeps it (`otp.%` and `nickname.%` stay as 0018 set them).
-- Phase: expand; data only.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse these rows (as for 0007 and 0062).
--   * Safe to run a second time: each UPDATE touches only keys with no group.

UPDATE remote_config SET group_key = 'platform' WHERE key LIKE 'app.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'platform' WHERE key LIKE 'markets.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'chat' WHERE key LIKE 'chat.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'chat' WHERE key LIKE 'calls.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'chat' WHERE key LIKE 'dm_request.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'chat' WHERE key LIKE 'unmatch.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'safety' WHERE key LIKE 'appeals.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'safety' WHERE key LIKE 'cases.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'support' WHERE key LIKE 'contact.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'support' WHERE key LIKE 'help.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'support' WHERE key LIKE 'support.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'notifications' WHERE key LIKE 'email.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'notifications' WHERE key LIKE 'newsletter.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'privacy' WHERE key LIKE 'privacy.%' AND group_key IS NULL;
UPDATE remote_config SET group_key = 'auth' WHERE key LIKE 'security.%' AND group_key IS NULL;
-- `profile.%` (0049's profile.strength_weights, MOD-04-API-01) joins the member profile group, with
-- nickname.% and media.% (coordinator, 12 Dec 2026; review of #421).
UPDATE remote_config SET group_key = 'presence' WHERE key LIKE 'profile.%' AND group_key IS NULL;
