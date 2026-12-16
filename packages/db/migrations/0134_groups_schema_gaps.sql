-- 0134 · MOD-12-DB-01 (P-0530; TRX-315; MOD-12 plan §3.1, §8.1; GAP-MOD12-03, GAP-MOD12-04,
-- GAP-MOD12-09; TRX-083 decided 26 Nov 2026; api-coordinator 15 Dec 2026). Phase: expand.
-- The accepted schema gaps of Groups.
--
-- 1. GAP-MOD12-03 (TRX-083): `group_message_client_ids`, send idempotency for group posts. A
--    unique key cannot span the partitioned `group_messages`, so, as `message_client_ids` does for
--    chat, the key goes in first in the message's transaction; a conflict is a retry and returns
--    the original message. Retention 7 days, as `message_client_ids` (the purge is GAP-MOD12-14).
--    Row-level security as migration 0071 gave `message_client_ids` (enabled without FORCE; the
--    worker, admin API and backup hold BYPASSRLS): the member reads their own keys and adds one
--    only as the sender and only for a group they are an active member of. No update or delete.
--    The member API's table privileges come from roles.sql's default privileges.
-- 2. GAP-MOD12-04 (TRX-083): the `group_messages.user` rate-limit policy, 30 posts a minute per
--    account. The pub/sub channel `ch:group:{group_id}` is Redis (TRX-053, applied): nothing here.
-- 3. GAP-MOD12-09: nothing to add. The job `group_invites.expire` (TRX-049) and the keys
--    `groups.invite_expiry_days` and `groups.message_max_chars` (TRX-051) are seeded by 0007; the
--    reaction set and the icon keys wait for the owner (TRX-101) and are not seeded with a guess.
--
-- Run notes
--   * Safe to run a second time (IF NOT EXISTS, DROP POLICY IF EXISTS, ON CONFLICT DO NOTHING).
--   * Down: DROP TABLE group_message_client_ids; DELETE FROM rate_limit_policies
--     WHERE key = 'group_messages.user'.

-- 1 ------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS group_message_client_ids (
  sender_id     uuid NOT NULL,
  client_msg_id uuid NOT NULL,
  group_id      uuid NOT NULL,
  message_id    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sender_id, client_msg_id)
);
CREATE INDEX IF NOT EXISTS idx_group_msg_client_ids_brin
  ON group_message_client_ids USING brin (created_at);
COMMENT ON TABLE group_message_client_ids IS 'Idempotency for group message sends from the offline outbox (GAP-MOD12-03, TRX-083; a unique key cannot span the partitioned group_messages). Insert first in the same transaction as the message; conflict = duplicate retry, return the original. Retention 7 days, as message_client_ids. PII: none.';

ALTER TABLE group_message_client_ids ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS group_message_client_ids_own_read ON group_message_client_ids;
DROP POLICY IF EXISTS group_message_client_ids_add ON group_message_client_ids;
CREATE POLICY group_message_client_ids_own_read ON group_message_client_ids FOR SELECT
  USING (sender_id = app_current_user_id());
CREATE POLICY group_message_client_ids_add ON group_message_client_ids FOR INSERT
  WITH CHECK (sender_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM group_members gm
                          WHERE gm.group_id = group_message_client_ids.group_id
                            AND gm.user_id = app_current_user_id()
                            AND gm.status = 'active'));

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds,
                                 applies_to, description)
VALUES ('group_messages.user', 'account', 30, 60, NULL, 'POST /v1/groups/*/messages',
        'Group messages per minute')
ON CONFLICT (key) DO NOTHING;
