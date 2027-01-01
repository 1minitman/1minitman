-- 0378 · P-1420 (TRX-1195; GAP-MOD11-15; coordinator, 1 Jan 2027): rule 14's "marked" half.
-- Phase: expand; one nullable column, nothing else.
--
-- MOD-11 rule 14: "the member's locale; a missing translation falls back to `en` and is marked"
-- [ADM A25]. `notifications.deliver` has fallen back since MOD-11-WRK-01, but `notifications` had no
-- column for the mark (v1 recorded none; a later migration was to add it, coordinator 9 Dec 2026).
--
-- notifications.copy_locale: the locale the delivered copy was written in, set by the worker when it
-- first renders the row (a template's strings, or a broadcast's own content, in-app included since
-- P-1416). A row rendered from the member's own locale has copy_locale = locale; a fallback has `en`
-- while locale is not: that is the mark. The locale rather than a flag, as the A25 preview already
-- reports `copy_locale`. Null until the row is first rendered: a template's in-app rows (the app
-- renders their keys), rows suppressed or waiting before their copy, and every row sent before this
-- migration (no backfill: nothing recorded which copy they used). A row that waits after its copy
-- was rendered (a sender not configured) keeps its mark.
--
--   * Down: ALTER TABLE notifications DROP COLUMN copy_locale.

ALTER TABLE notifications ADD COLUMN copy_locale app_locale;

COMMENT ON COLUMN notifications.copy_locale IS
  'P-1420 (TRX-1195; GAP-MOD11-15; MOD-11 rule 14): the locale the delivered copy was written in, set by notifications.deliver when it first renders the row. copy_locale <> locale marks an en fallback. Null until the row is first rendered (a template''s in-app rows, rows suppressed or waiting before their copy) and for rows sent before 0378. PII: none.';
