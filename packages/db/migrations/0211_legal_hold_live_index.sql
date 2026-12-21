-- 0211 · MOD-16-API-05a, legal holds: one hold per subject while it protects (P-0702; TRX-480;
-- GAP-MOD16-51; coordinator, 20 Dec 2026). Phase: expand.
--
-- `uq_legal_hold_live` (0001) allowed one hold per subject `WHERE released_at IS NULL`. A rejected
-- placement has no `released_at` (the CHECK pairs it with `released_by`, and nobody released it),
-- so one rejected request blocked every later hold on that member, report or conversation. The
-- index now covers exactly the holds that protect data, as has_legal_hold() reads them: status
-- `pending_approval` or `live`. A released hold always has `released_at`, so every row the new
-- condition covers was covered before: no existing data can break the rebuild
-- (change-set-0211.test.ts runs it over rejected and released rows).
--
-- Run notes
--   * No data changes. Safe to run a second time.
--   * The index is rebuilt in this file's transaction; the table is small (one row per hold).

DROP INDEX IF EXISTS uq_legal_hold_live;
CREATE UNIQUE INDEX uq_legal_hold_live ON legal_holds (scope_kind, scope_id)
  WHERE status IN ('pending_approval', 'live');
COMMENT ON INDEX uq_legal_hold_live IS
  'One protecting hold per subject: pending approval or live, as has_legal_hold() reads them. A rejected or released hold does not block a new one (0211, GAP-MOD16-51).';
