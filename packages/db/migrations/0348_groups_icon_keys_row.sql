-- 0348 · P-1266 (TRX-1040; GAP-MOD12-26; launch survey P-1255 item 19, P-1130 M13): the
-- `groups.icon_keys` remote-config row, so the owner can set the group icon list from the console.
-- Phase: expand; data only.
--
-- The console edits only rows that exist (`PUT /admin/v1/config/remote/{key}`, under approval),
-- and this key was never seeded (TRX-101: the list is the owner's). As 0158 did for its sibling
-- `groups.reaction_set`, the row is seeded not set: JSON null, which the API already reads as "no
-- list" (`groups-store.ts` `iconKeys`), so no icon is accepted until the owner sets one and a
-- second admin approves it. Public, as the app offers the icons from it.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value already set is kept).
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: DELETE FROM remote_config WHERE key = 'groups.icon_keys' (only while still null).

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
 ('groups.icon_keys', 'null', 'json',
  'The icons a group may have (an array of icon keys, each ^[a-z_]{2,30}$); a group is created without an icon while not set',
  true, 'GAP-MOD12-26', 'groups')
ON CONFLICT (key) DO NOTHING;
