-- MOD-11-API-06 (GAP-MOD11-26, coordinator 10 Dec 2026). The admin list of e-mail suppressions
-- (`GET /admin/v1/email-suppressions`, [ADM A26]) pages by keyset, and a keyset cursor carries the
-- row's id to break ties. The only key was the address itself, which no answer may carry
-- (GAP-MOD11-23). The new `id` is that tie-break only: it is never returned except inside a
-- cursor and never used in a path. `email` stays the primary key, so the worker's lookup and the
-- Resend webhook's insert are unchanged. Existing rows each get their own id when the column is
-- added.

ALTER TABLE email_suppressions ADD COLUMN id uuid NOT NULL DEFAULT uuid_v7();
ALTER TABLE email_suppressions ADD CONSTRAINT uq_email_suppressions_id UNIQUE (id);
CREATE INDEX idx_email_suppressions_created ON email_suppressions (created_at DESC, id DESC);
