-- 0377 · P-1416 (TRX-1191; GAP-MOD11-53; coordinator, 1 Jan 2027): a broadcast's own in-app content
-- in the D16 inbox.
-- Phase: expand; one column added, one NOT NULL dropped, two CHECKs and one index added.
--
-- TRX-167 (6) decided that in-app rows of a broadcast written as content (no template) wait
-- (`in_app_content_not_in_v1`), since inbox_items held template rows only, and that a later task
-- adds `inbox_items.broadcast_id` with a nullable `template_code` and the member read. This is it:
--   * `broadcast_id`: the broadcast an inbox row came from. NO ACTION: nothing deletes a broadcast
--     (A26 cancels; the row stays, as every notification row of it does).
--   * `template_code` may be null: a row is a template's or a broadcast's, exactly one of them
--     (ck_inbox_items_source). Every row before this one is a template's.
--   * A broadcast row keeps the copy the member was sent, in their locale else English, in
--     `params` as `title` and `body` (ck_inbox_items_broadcast_copy): a snapshot at delivery, as a
--     sent e-mail or push is. Broadcast copy is staff-written text, never member data. A missing
--     key is refused too: jsonb_typeof of it is NULL, which a CHECK would let through uncoalesced.
-- No grant changes: the member reads and marks its own rows (0080's policies), the worker writes.
--
--   * Down: delete the broadcast rows, then DROP the two CHECKs, the index and the column, and set
--     template_code NOT NULL again.

ALTER TABLE inbox_items
  ADD COLUMN IF NOT EXISTS broadcast_id uuid REFERENCES broadcast_campaigns(id),
  ALTER COLUMN template_code DROP NOT NULL;

ALTER TABLE inbox_items
  DROP CONSTRAINT IF EXISTS ck_inbox_items_source,
  ADD CONSTRAINT ck_inbox_items_source
    CHECK ((template_code IS NULL) <> (broadcast_id IS NULL)),
  DROP CONSTRAINT IF EXISTS ck_inbox_items_broadcast_copy,
  ADD CONSTRAINT ck_inbox_items_broadcast_copy
    CHECK (broadcast_id IS NULL
           OR (coalesce(jsonb_typeof(params -> 'title'), '') = 'string'
               AND coalesce(jsonb_typeof(params -> 'body'), '') = 'string'));

CREATE INDEX IF NOT EXISTS idx_inbox_broadcast ON inbox_items (broadcast_id)
  WHERE broadcast_id IS NOT NULL;

COMMENT ON COLUMN inbox_items.broadcast_id IS
  'P-1416 (TRX-1191, GAP-MOD11-53): the broadcast this row came from (its in-app content); null for a template row. Exactly one of template_code and broadcast_id.';
COMMENT ON COLUMN inbox_items.template_code IS
  'The template a row renders from its i18n keys and params; null for a broadcast row, whose params hold the copy sent (title, body).';
