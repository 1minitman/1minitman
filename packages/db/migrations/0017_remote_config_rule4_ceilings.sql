-- 0017 · MOD-02-API-05 (GAP-MOD02-21, TRX-133): the database ceilings of MOD-02 rule 4 as row
-- ranges, so the console and the API read one source.
--
-- Rule 4 names four keys whose values the database itself caps elsewhere. intro.voice_max_seconds
-- already carries max_value 20 (baseline B13); this file gives the other three theirs:
-- media.clip_max_seconds 30, trusted_contacts.max 3, groups.max_members 500. The seeded values
-- are at the ceiling, so no stored value falls outside its range. Units and lower bounds are left
-- as they are.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse these updates (as for 0007).
--   * Safe to run a second time.

UPDATE remote_config SET max_value = 30  WHERE key = 'media.clip_max_seconds';
UPDATE remote_config SET max_value = 3   WHERE key = 'trusted_contacts.max';
UPDATE remote_config SET max_value = 500 WHERE key = 'groups.max_members';
