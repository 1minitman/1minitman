-- 0031 · MOD-11-API-05c-b (TRX-037, TRX-174; GAP-MOD11-04, GAP-MOD11-47, coordinator 10 Dec 2026):
-- which member dismissed which in-app announcement.
--
-- `GET /v1/me/announcements` leaves out the announcements a member dismissed, and
-- `POST /v1/me/announcements/{id}/dismiss` writes the row (a repeat writes nothing). The table is
-- GAP-MOD11-04's, as TRX-037 settled it. A member reads and writes only their own rows
-- (row-level security, as `inbox_items`). Rows go with the member or the announcement (cascade);
-- the announcement's 2-year retention therefore covers them. PII: personal (who saw what).
--
-- Run notes
--   * Run `pnpm db:roles` afterwards: the grants follow the schema.
--   * Not safe to run a second time (CREATE TABLE); the runner records it once.

CREATE TABLE announcement_dismissals (
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  announcement_id uuid NOT NULL REFERENCES in_app_announcements(id) ON DELETE CASCADE,
  dismissed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, announcement_id)
);
-- The cascade from an announcement looks rows up by announcement.
CREATE INDEX idx_announce_dismiss_announcement ON announcement_dismissals (announcement_id);
COMMENT ON TABLE announcement_dismissals IS 'MOD-11 TRX-037 GAP-MOD11-04: in-app announcements a member dismissed (D1 banner, D16 card); GET /v1/me/announcements leaves them out. Own rows only (RLS). Goes with the member or the announcement. PII: personal.';

ALTER TABLE announcement_dismissals ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_dismissals_own ON announcement_dismissals FOR ALL
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());
