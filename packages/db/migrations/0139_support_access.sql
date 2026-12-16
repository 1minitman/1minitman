-- 0139 · MOD-14-DB-followup-support-rls (P-0539; TRX-324; GAP-MOD14-19; MOD-14 plan §4.3 rules 3,
-- 5, 6; TRX-054; api-coordinator 15 Dec 2026). Phase: expand.
-- Row-level security on the member-owned Support tables, on the 0135 pattern, before any MOD-14
-- member route reads them. Enabled without FORCE, as in the baseline (section 22): the owner runs
-- migrations, and app_worker, app_admin_api and app_backup hold BYPASSRLS, so staff routes and jobs
-- are unchanged. Plan rule 6's application-layer check stays; this is the second line.
--
-- 1. Reads (app_api, with a member set):
--      support_tickets     the member's own tickets
--      support_messages    the messages of a ticket the member can read, never an internal note
--                          (rule 5: `is_internal_note`)
--      feedback            the member's own
--      help_article_votes  the member's own
-- 2. Member writes as app_api, only where no plan rule needs more than the row itself:
--      feedback            their own (POST /v1/feedback)
--      help_article_votes  their own vote, and change its answer (rule 3: one per member and
--                          article, `uq_help_vote_user`; the API keeps the article's counters in
--                          step in the same transaction, `help_articles` having no row policy); a
--                          visitor's vote (no member set) only with no `user_id` and an
--                          `anon_device_hash` (DEC-039's interim, GAP-MOD14-12)
--    There is no member policy to write a ticket or a message: opening a ticket, replying and the
--    status moves (rules 4, 8) go through the guarded definer functions the MOD-14 API tasks add
--    with their routes, as 0084's send_message() came after 0071.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the vote column grants are there.
--   * Every statement is safe to run a second time.

ALTER TABLE support_tickets    ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_messages   ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback           ENABLE ROW LEVEL SECURITY;
ALTER TABLE help_article_votes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS support_tickets_own_read ON support_tickets;
CREATE POLICY support_tickets_own_read ON support_tickets FOR SELECT
  USING (user_id = app_current_user_id());

-- The ticket subquery runs under support_tickets_own_read: only the member's own tickets.
DROP POLICY IF EXISTS support_messages_own_read ON support_messages;
CREATE POLICY support_messages_own_read ON support_messages FOR SELECT
  USING (NOT is_internal_note
         AND EXISTS (SELECT 1 FROM support_tickets t WHERE t.id = support_messages.ticket_id));

DROP POLICY IF EXISTS feedback_own_read ON feedback;
DROP POLICY IF EXISTS feedback_own_add ON feedback;
CREATE POLICY feedback_own_read ON feedback FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY feedback_own_add ON feedback FOR INSERT
  WITH CHECK (user_id = app_current_user_id());

DROP POLICY IF EXISTS help_article_votes_own_read ON help_article_votes;
DROP POLICY IF EXISTS help_article_votes_add ON help_article_votes;
DROP POLICY IF EXISTS help_article_votes_own_change ON help_article_votes;
CREATE POLICY help_article_votes_own_read ON help_article_votes FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY help_article_votes_add ON help_article_votes FOR INSERT
  WITH CHECK (CASE WHEN app_current_user_id() IS NULL
                   THEN user_id IS NULL AND anon_device_hash IS NOT NULL
                   ELSE user_id = app_current_user_id() END);
CREATE POLICY help_article_votes_own_change ON help_article_votes FOR UPDATE
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
