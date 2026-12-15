-- 0140 · MOD-14-API-01 (P-0540; TRX-325; MOD-14 plan §4.3 rule 3; DEC-039; api-coordinator
-- 15 Dec 2026). Phase: expand.
--
-- 1. One vote per visit per article, in the database (coordinator, Q1 (a)): a visitor's vote is
--    keyed by the SHA-256 of a random per-visit id (DEC-039's interim, GAP-MOD14-12), so concurrent
--    votes can never count twice. The member's one-vote index (`uq_help_vote_user`) is 0001's.
-- 2. cast_help_vote(article, helpful, opened_chat, visit hash): the only way a vote is cast or
--    changed. Rule 3: the article's `helpful_yes` / `helpful_no` move with the vote, in the same
--    transaction. The member is the caller (app.user_id); with no member set, the visit hash keys
--    the vote, and a member's call ignores it. A definer, because a visitor cannot read their earlier
--    vote under 0139's row policies, and the counters are on `help_articles`. The answer is
--    `inserted`, `changed` or `unchanged`. Search path pinned; only app_api may execute it
--    (roles.sql). 0139's member vote policies stay, unused by the API. Only a live article takes a
--    vote (rule 1's live: a live revision, not archived, not past `unpublish_at`), checked here as
--    well as by the route, so a direct call cannot move a draft's or an archived article's counters.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the function's EXECUTE is there.
--   * Every statement is safe to run a second time.

CREATE UNIQUE INDEX IF NOT EXISTS uq_help_vote_anon ON help_article_votes (article_id, anon_device_hash)
  WHERE user_id IS NULL;

CREATE OR REPLACE FUNCTION cast_help_vote(p_article uuid, p_helpful boolean, p_opened_chat boolean,
                                          p_visit_hash bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_member uuid := app_current_user_id();
  v_inserted uuid;
  v_old boolean;
BEGIN
  IF v_member IS NULL AND (p_visit_hash IS NULL OR octet_length(p_visit_hash) <> 32) THEN
    RAISE EXCEPTION 'a visitor''s vote needs its visit hash' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM help_articles a
                  WHERE a.id = p_article AND a.live_revision_id IS NOT NULL
                    AND a.status <> 'archived'
                    AND (a.unpublish_at IS NULL OR a.unpublish_at > now())) THEN
    RAISE EXCEPTION 'help article % is not live', p_article USING ERRCODE = 'P0002';
  END IF;
  IF v_member IS NOT NULL THEN
    INSERT INTO help_article_votes (article_id, user_id, helpful, opened_chat)
    VALUES (p_article, v_member, p_helpful, p_opened_chat)
    ON CONFLICT (article_id, user_id) WHERE user_id IS NOT NULL DO NOTHING
    RETURNING id INTO v_inserted;
  ELSE
    INSERT INTO help_article_votes (article_id, anon_device_hash, helpful, opened_chat)
    VALUES (p_article, p_visit_hash, p_helpful, p_opened_chat)
    ON CONFLICT (article_id, anon_device_hash) WHERE user_id IS NULL DO NOTHING
    RETURNING id INTO v_inserted;
  END IF;

  IF v_inserted IS NOT NULL THEN
    UPDATE help_articles
       SET helpful_yes = helpful_yes + (CASE WHEN p_helpful THEN 1 ELSE 0 END),
           helpful_no  = helpful_no  + (CASE WHEN p_helpful THEN 0 ELSE 1 END)
     WHERE id = p_article;
    RETURN 'inserted';
  END IF;

  -- A vote already stands: lock it, change it, and move the counters by the difference.
  SELECT v.helpful INTO v_old FROM help_article_votes v
   WHERE v.article_id = p_article
     AND (CASE WHEN v_member IS NOT NULL THEN v.user_id = v_member
               ELSE v.user_id IS NULL AND v.anon_device_hash = p_visit_hash END)
   FOR UPDATE;
  UPDATE help_article_votes v SET helpful = p_helpful, opened_chat = v.opened_chat OR p_opened_chat
   WHERE v.article_id = p_article
     AND (CASE WHEN v_member IS NOT NULL THEN v.user_id = v_member
               ELSE v.user_id IS NULL AND v.anon_device_hash = p_visit_hash END);
  IF v_old IS NOT DISTINCT FROM p_helpful THEN
    RETURN 'unchanged';
  END IF;
  UPDATE help_articles
     SET helpful_yes = greatest(helpful_yes + (CASE WHEN p_helpful THEN 1 ELSE -1 END), 0),
         helpful_no  = greatest(helpful_no  + (CASE WHEN p_helpful THEN -1 ELSE 1 END), 0)
   WHERE id = p_article;
  RETURN 'changed';
END $$;
REVOKE ALL ON FUNCTION cast_help_vote(uuid, boolean, boolean, bytea) FROM PUBLIC;
COMMENT ON FUNCTION cast_help_vote(uuid, boolean, boolean, bytea) IS 'MOD-14 rule 3 (P-0540, TRX-325): casts or changes the caller''s vote on a help article (the member''s, else the visit hash''s), moving helpful_yes / helpful_no in the same transaction; one vote per member or visit per article (uq_help_vote_user, uq_help_vote_anon).';
