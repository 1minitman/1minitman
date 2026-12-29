-- 0324 · P-1085 (TRX-861): plural keys retired, as ruled by api-coordinator on 26 Dec 2026.
-- Phase: contract; catalogue rows deleted, no table change.
--
-- P-1085 writes member-facing counts as ICU plurals ("1 member", "2 members") in `packages/i18n`:
-- 16 pairs of `.one` / `.other` keys are folded into one key each, and 17 keys that had only a
-- plural form are renamed with both forms (a renamed key, so a published row with the old single
-- form cannot stand in for the new text). The 49 old keys leave the bundle; this file deletes
-- their `i18n_strings` rows in every locale (English `published` from the bundle import, Naijá and
-- French `draft`), so no orphaned row is left behind. The new keys arrive by `pnpm i18n:import`.
--
-- A publish drops a key with no row left from the next snapshot (P-1095, TRX-869). Until each
-- locale's next publish, the served snapshot still carries the old keys: devices ignore keys
-- their bundle lacks, and `pnpm i18n:export` must wait for that publish, or it writes them back.
--
-- Run notes
--   * Safe to run a second time: deleting rows that are gone deletes nothing.
--   * Down: none. The old wording is in the bundle's history (before P-1085), and
--     `pnpm i18n:import` from that bundle would insert it again.

DELETE FROM i18n_strings
 WHERE key IN (
  'as1.cleared.credit',
  'as1.side.sent',
  'auth.enterCode.sent.one',
  'auth.enterCode.sent.other',
  'auth.enterCode.sentSms.one',
  'auth.enterCode.sentSms.other',
  'auth.enterCode.wrongSms.one',
  'auth.enterCode.wrongSms.other',
  'auth.locked.title.one',
  'auth.locked.title.other',
  'auth.newPassword.ruleLength.one',
  'auth.newPassword.ruleLength.other',
  'auth.resetCode.body.one',
  'auth.resetCode.body.other',
  'auth.signUp.code.body.one',
  'auth.signUp.code.body.other',
  'auth.signUp.code.wrong.one',
  'auth.signUp.code.wrong.other',
  'billing.lapse.count.clips',
  'billing.lapse.count.clips.any',
  'billing.lapse.count.conversations',
  'billing.lapse.count.conversations.any',
  'billing.lapse.count.photos',
  'billing.lapse.count.photos.any',
  'billing.trial.offer',
  'chat.image.count',
  'common.ago.day.one',
  'common.ago.day.other',
  'common.ago.hour.one',
  'common.ago.hour.other',
  'common.ago.minute.one',
  'common.ago.minute.other',
  'deck.openingSoon.body',
  'deck.scarcity.joined.one',
  'deck.scarcity.joined.other',
  'deck.scarcity.left.one',
  'deck.scarcity.left.other',
  'filters.count.about',
  'groups.members',
  'h6.appeal.sent',
  'likesFilter.apply',
  'maybe.curious.one',
  'maybe.curious.other',
  'offline.banner.sent.one',
  'offline.banner.sent.other',
  'pm1.upload.refused.too_long',
  'requests.daysLeft',
  'settings.devices.one',
  'settings.devices.other'
 );
