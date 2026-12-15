-- 0135 · MOD-12-DB-followup-group-rls (P-0531; TRX-316; GAP-MOD12-15; MOD-12 plan §3.1 "What is
-- absent", §4.3 rules 8, 10, 14, 19, 20, 22; api-coordinator 15 Dec 2026). Phase: expand.
-- Row-level security on the Groups tables, on the GAP-MOD08-16 pattern (migration 0071), before any
-- MOD-12 API route reads them. Enabled without FORCE, as in the baseline (section 22): the owner
-- runs migrations, and app_worker, app_admin_api and app_backup hold BYPASSRLS.
--
-- 1. Two helpers the policies call, so no policy reads a table whose policy reads it back. Each
--    answers for the caller only (app.user_id; no member, no answer), runs as its owner with the
--    search path pinned, and only app_api may execute it (roles.sql):
--      group_member_status(group)  the caller's membership status in the group, or NULL
--      is_group_manager(group)     the caller is the group's active owner or admin
-- 2. Reads (app_api, with a member set). `list_groups()` (0137) restates the listing part of these
--    rules as a definer so the lists can use their indexes: a change to group visibility must change
--    both (its parity test checks every row it returns is readable here).
--      groups                   an active, undeleted group that is not invite-only (browsing; who
--                               may browse is GAP-MOD12-06's, an API rule); and any group the member
--                               owns, holds a membership row in, or has a pending invite to
--      group_rules              those of a group the member can read
--      group_members            the member's own rows; the active rows of a group the member is
--                               active in; every row of a group the member manages (requests).
--                               Rule 19: never the row of someone in a blocked pair with the member
--      group_invites            the inviter's and the invitee's own; the group's managers
--      group_messages           a group the member is active in; rule 19: never a message whose
--                               sender is in a blocked pair with the member
--      group_message_reactions  a group the member is active in, minus blocked pairs (rule 19)
-- 3. Member writes as app_api, only where no plan rule applies: their own reaction (add, change,
--    remove) on a message they can read, while active in the group (rule 20); their own membership
--    row's `muted` and `last_read_at` (column grants in roles.sql); their own send key
--    (`group_message_client_ids`, 0134). There is no member policy to insert, update or delete
--    anything else: creating a group, its rules, joining and leaving (rules 7–9, 17), approving,
--    removing, posting (rules 10–14, with the unread counts), invites (rules 15, 16) and owner
--    edits (rule 18) go through the guarded definer functions MOD-12-API-03 to -08 add with their
--    routes, as 0084's send_message() came after 0071.
-- 4. Rule 22 (MOD-12 plan §4.3; ADM A18, AD-11): no admin route returns `group_messages.body`. The
--    admin API's SELECT on `group_messages` is taken back and every other column granted by name
--    (roles.sql, as TRX-243 did for `messages.body`). Report evidence of a group message reaches
--    staff through MOD-09's snapshot (GAP-MOD12-16).
-- 5. `group_messages` partitions: with row security on the parent, 0080's
--    match_partition_privileges() gives the two API roles nothing on a partition (roles.sql for
--    the existing ones, ensure_monthly_partitions() for each new one), so the rows are reached only
--    through the parent, where the policies and the column grants apply.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the helpers' EXECUTE, the member column grants,
--     the admin column grants and the partition step are there.
--   * Every statement is safe to run a second time.

-- 1 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION group_member_status(p_group uuid)
RETURNS group_member_status_t
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT gm.status FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = app_current_user_id();
$$;
REVOKE ALL ON FUNCTION group_member_status(uuid) FROM PUBLIC;
COMMENT ON FUNCTION group_member_status(uuid) IS 'The calling member''s membership status in the group, or NULL (no row, or no member set). For the Groups row policies (migration 0135, TRX-316).';

CREATE OR REPLACE FUNCTION is_group_manager(p_group uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM group_members gm
                  WHERE gm.group_id = p_group AND gm.user_id = app_current_user_id()
                    AND gm.status = 'active' AND gm.role IN ('owner', 'admin'));
$$;
REVOKE ALL ON FUNCTION is_group_manager(uuid) FROM PUBLIC;
COMMENT ON FUNCTION is_group_manager(uuid) IS 'Whether the calling member is the group''s active owner or admin. For the Groups row policies (migration 0135, TRX-316).';

-- 2, 3 ---------------------------------------------------------------------------------------
ALTER TABLE groups                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_rules             ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_members           ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_invites           ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_messages          ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_message_reactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS groups_member_read ON groups;
CREATE POLICY groups_member_read ON groups FOR SELECT
  USING (app_current_user_id() IS NOT NULL
         AND ((status = 'active' AND deleted_at IS NULL AND join_rule <> 'invite')
              OR owner_id = app_current_user_id()
              OR group_member_status(id) IS NOT NULL
              OR EXISTS (SELECT 1 FROM group_invites i
                          WHERE i.group_id = groups.id AND i.invitee_id = app_current_user_id()
                            AND i.status = 'pending')));

DROP POLICY IF EXISTS group_rules_member_read ON group_rules;
CREATE POLICY group_rules_member_read ON group_rules FOR SELECT
  USING (EXISTS (SELECT 1 FROM groups g WHERE g.id = group_rules.group_id));

DROP POLICY IF EXISTS group_members_member_read ON group_members;
DROP POLICY IF EXISTS group_members_own_update ON group_members;
CREATE POLICY group_members_member_read ON group_members FOR SELECT
  USING (user_id = app_current_user_id()
         OR (((status = 'active' AND group_member_status(group_id) = 'active')
              OR is_group_manager(group_id))
             AND NOT is_blocked_pair(app_current_user_id(), user_id)));
CREATE POLICY group_members_own_update ON group_members FOR UPDATE
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());

DROP POLICY IF EXISTS group_invites_member_read ON group_invites;
CREATE POLICY group_invites_member_read ON group_invites FOR SELECT
  USING (app_current_user_id() IN (inviter_id, invitee_id) OR is_group_manager(group_id));

DROP POLICY IF EXISTS group_messages_member_read ON group_messages;
CREATE POLICY group_messages_member_read ON group_messages FOR SELECT
  USING (group_member_status(group_id) = 'active'
         AND (sender_id IS NULL OR NOT is_blocked_pair(app_current_user_id(), sender_id)));

DROP POLICY IF EXISTS group_message_reactions_member_read ON group_message_reactions;
DROP POLICY IF EXISTS group_message_reactions_own_add ON group_message_reactions;
DROP POLICY IF EXISTS group_message_reactions_own_change ON group_message_reactions;
DROP POLICY IF EXISTS group_message_reactions_own_remove ON group_message_reactions;
CREATE POLICY group_message_reactions_member_read ON group_message_reactions FOR SELECT
  USING (group_member_status(group_id) = 'active'
         AND NOT is_blocked_pair(app_current_user_id(), user_id));
-- Rule 20: every active member may react, on a message they can read (the subquery runs under
-- group_messages_member_read: not deleted, not from a blocked pair).
CREATE POLICY group_message_reactions_own_add ON group_message_reactions FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND group_member_status(group_id) = 'active'
              AND EXISTS (SELECT 1 FROM group_messages m
                           WHERE m.group_id = group_message_reactions.group_id
                             AND m.id = group_message_reactions.message_id
                             AND m.created_at = group_message_reactions.message_created_at
                             AND m.deleted_at IS NULL));
-- An UPDATE that reads no column (no WHERE, RETURNING or column-referencing SET) is checked by
-- this policy alone, not by the read policy: the active check here refuses a member who left
-- (review, 15 Dec 2026). The column grant leaves only the emoji.
CREATE POLICY group_message_reactions_own_change ON group_message_reactions FOR UPDATE
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id() AND group_member_status(group_id) = 'active');
CREATE POLICY group_message_reactions_own_remove ON group_message_reactions FOR DELETE
  USING (user_id = app_current_user_id());
