-- 0106 · MOD-09-WRK-02 (P-0497; TRX-286): the deferred block effects, closing GAP-MOD09-32, as
-- agreed with api-coordinator on 14 Dec 2026.
-- Phase: expand. One column, one index and one job row are added; finalize_block() (0099) is
-- dropped and created again with a wider result, its body unchanged apart from the lines marked
-- 0106.
--
-- 1. blocks.finalized_at: when finalize_block() applied the irreversible effects of the block
--    (TRX-004: match `blocked`, open conversations closed `blocked`). Null while the block is inside
--    its undo window, after an Undo or unblock that came first, and until the job reaches it.
-- 2. idx_blocks_to_finalize: the job's finder, live blocks not yet finalized by undo_until. Rows
--    leave the index once finalized or unblocked, so a run never rescans finished blocks.
-- 3. finalize_block(block): as in 0099 (the only place the irreversible effects happen; the lock
--    order is the block, the pair's active match, then each open conversation in id order, as
--    0091's close path), plus:
--      * a live block past undo_until is marked finalized_at = now() when it is acted on, even
--        when there is nothing left to close;
--      * a block already finalized is a no-op that answers nothing done;
--      * the result names what was closed: o_conversation_ids and the pair (o_blocker,
--        o_blocked), so the worker announces exactly those conversations after its commit.
--    DROP and CREATE (the result type changes) loses the function's settings and grants: SECURITY
--    DEFINER and the pinned search_path are set again below, PUBLIC is revoked again, and EXECUTE
--    for app_worker is granted by roles/roles.sql, which runs after every migration. unblock_member()
--    (0099) calls it with PERFORM, which takes any result, so it is not redefined.
-- 4. worker_jobs row `blocks.finalize`: every minute (MOD-09-WRK-02); runnable on demand, since a
--    run with nothing due changes nothing and a repeat finalizes nothing twice.
--
-- Error codes (unchanged from 0099):
--   42501 member context required / actor mismatch (0007 actor guard)
--
-- Run notes
--   * Every statement is safe to run a second time.
--   * No backfill: blocks already past their window before this migration carry a null
--     finalized_at and are finalized by the first run of the job (finalize_block() is idempotent).

-- ---------------------------------------------------------------------------------------------
-- 1. blocks.finalized_at
-- ---------------------------------------------------------------------------------------------
ALTER TABLE blocks ADD COLUMN IF NOT EXISTS finalized_at timestamptz;
COMMENT ON COLUMN blocks.finalized_at IS
  'When finalize_block() applied the irreversible effects of this block (TRX-004): match blocked, open conversations closed. Null inside the undo window, after an unblock that came first, and until the blocks.finalize job reaches it. Migration 0106 (MOD-09-WRK-02, TRX-286).';

-- ---------------------------------------------------------------------------------------------
-- 2. idx_blocks_to_finalize
-- ---------------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_blocks_to_finalize ON blocks (undo_until)
  WHERE unblocked_at IS NULL AND finalized_at IS NULL;

-- ---------------------------------------------------------------------------------------------
-- 3. finalize_block()
-- ---------------------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS finalize_block(uuid);
CREATE OR REPLACE FUNCTION finalize_block(p_block uuid)
RETURNS TABLE (o_match_blocked boolean, o_closed int, o_conversation_ids uuid[], o_blocker uuid,
               o_blocked uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_block public.blocks%ROWTYPE;
  v_match uuid;
  v_conv uuid;
  v_closed int := 0;
  v_ids uuid[] := '{}';
BEGIN
  -- 0007 actor guard; in a member context (through unblock_member()) the actor is the blocker.
  IF app_current_user_id() IS NULL
     AND NOT (pg_has_role(session_user, current_user, 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- Lock order: the block, the match, then each conversation in id order.
  SELECT * INTO v_block FROM public.blocks WHERE id = p_block FOR UPDATE;
  -- 0106: an already finalized block is done.
  IF NOT FOUND OR v_block.unblocked_at IS NOT NULL OR v_block.finalized_at IS NOT NULL
     OR v_block.undo_until > now() THEN
    RETURN QUERY SELECT false, 0, '{}'::uuid[], v_block.blocker_id, v_block.blocked_id;
    RETURN;
  END IF;
  IF app_current_user_id() IS NOT NULL AND app_current_user_id() IS DISTINCT FROM v_block.blocker_id THEN
    RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT m.id INTO v_match FROM public.matches m
   WHERE m.user_a = LEAST(v_block.blocker_id, v_block.blocked_id)
     AND m.user_b = GREATEST(v_block.blocker_id, v_block.blocked_id)
     AND m.status = 'active'
   ORDER BY m.id
   LIMIT 1
     FOR UPDATE;
  IF v_match IS NOT NULL THEN
    UPDATE public.matches
       SET status = 'blocked', ended_at = now(), ended_by = v_block.blocker_id, ended_reason = 'block',
           updated_at = now()
     WHERE id = v_match;
  END IF;
  FOR v_conv IN
    SELECT c.id FROM public.conversations c
     WHERE c.user_a = LEAST(v_block.blocker_id, v_block.blocked_id)
       AND c.user_b = GREATEST(v_block.blocker_id, v_block.blocked_id)
       AND c.state <> 'closed'
     ORDER BY c.id
       FOR UPDATE
  LOOP
    IF public.close_conversation_core(v_conv, 'blocked') THEN
      v_closed := v_closed + 1;
      v_ids := v_ids || v_conv; -- 0106
    END IF;
  END LOOP;
  -- 0106: marked done, with or without anything to close.
  UPDATE public.blocks SET finalized_at = now() WHERE id = p_block;
  RETURN QUERY SELECT v_match IS NOT NULL, v_closed, v_ids, v_block.blocker_id, v_block.blocked_id;
END $$;
REVOKE ALL ON FUNCTION finalize_block(uuid) FROM PUBLIC;
COMMENT ON FUNCTION finalize_block(uuid) IS
  'MOD-09 deferred block effects (TRX-004; 0099, widened by 0106): for a live block past undo_until and not yet finalized, blocks the pair''s active match and closes its open conversations as blocked through close_conversation_core() (lock order: block, match, conversations by id), then sets finalized_at. Idempotent: inside the window, after an unblock, or once finalized it does nothing. Returns what it closed and the pair. app_worker only (the blocks.finalize job); members reach it through unblock_member().';

-- ---------------------------------------------------------------------------------------------
-- 4. worker_jobs: blocks.finalize
-- ---------------------------------------------------------------------------------------------
INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
  ('blocks.finalize', 'every minute',
   'Apply the irreversible effects of each block past its undo window: match blocked, conversations closed',
   'A14', true, false, true, 'MOD-09-WRK-02, GAP-MOD09-32, TRX-286', '* * * * *')
ON CONFLICT (name) DO NOTHING;
