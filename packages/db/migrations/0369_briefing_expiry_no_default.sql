-- 0369 · MOD-10 (P-1377; TRX-1152; closes GAP-MOD10-47): the GD3 safety briefing's expiry has no
-- coded default any more. Phase: contract; one default dropped.
--
-- `safety_briefing_acks.expires_at` defaulted to `now() + interval '6 months'` while the refresh
-- period is the admin key `gold.briefing_refresh_months` (rule 3: everything admin-managed). The
-- only writer, the member API's GD3 acknowledgement (P-0514, `member-plan-choices-store.ts`),
-- always writes it from the key, so the default was only ever a second, coded period. Without
-- it, an insert that does not name the expiry fails (NOT NULL), so no row can take a period the
-- admin did not set.
--
-- Run notes
--   * Safe on a live database: no row changes; existing rows keep their expiry.
--   * Down: ALTER TABLE safety_briefing_acks ALTER COLUMN expires_at
--           SET DEFAULT now() + interval '6 months'.

ALTER TABLE safety_briefing_acks ALTER COLUMN expires_at DROP DEFAULT;
-- The table's comment said "refreshed every 6 months": the period is the key's (review of #1311).
COMMENT ON TABLE safety_briefing_acks IS 'GD3 cross-border safety briefing: all 4 cards viewed before the confirm tick; mandatory once, refreshed every gold.briefing_refresh_months months (expires_at). PII: none.';
COMMENT ON COLUMN safety_briefing_acks.expires_at IS
  'When the GD3 briefing must be refreshed: written by the member API from gold.briefing_refresh_months; no default, so a writer must name it. Migration 0369 (TRX-1152).';
