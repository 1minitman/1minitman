-- 0327 · P-1094 (TRX-861): the admin console's single-form plural keys retired, as ruled by
-- api-coordinator on 26 Dec 2026.
-- Phase: contract; catalogue rows deleted, no table change.
--
-- P-1094 writes the console's counts as ICU plurals (P-1085's formatter): five `_one` keys that
-- held the singular next to a plural key are folded into that key and leave the bundle. This file
-- deletes their `i18n_strings` rows in every locale so no orphaned row is left behind, as 0324 did
-- for the member app's keys.
--
-- A publish drops a key with no row left from the next snapshot (P-1095, TRX-869). Until each
-- locale's next publish the served snapshot still carries the old keys; `pnpm i18n:export` must
-- wait for that publish, or it writes them back into the bundle.
--
-- Run notes
--   * Safe to run a second time: deleting rows that are gone deletes nothing.
--   * Down: none. The old wording is in the bundle's history (before P-1094).

DELETE FROM i18n_strings
 WHERE key IN (
  'admin.idle.one_minute',
  'admin.time.day_ago',
  'admin.translations.caption_one',
  'admin.translations.publish_title_one',
  'admin.translations.published_one'
 );
