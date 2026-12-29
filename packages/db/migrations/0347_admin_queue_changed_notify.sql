-- 0347 · P-1248 (TRX-1022): every new review case, and every prompt answer that enters review, is
-- announced on the database's `admin_queue_changed` channel, so the worker can tell the admin
-- console's queues to read again (`queue.counts` on the admin stream, scoped as P-1236 rules). Phase:
-- expand; two trigger functions and three triggers, no table change.
--
-- Coordinator rulings (29 Dec 2026):
--
--   1. One hook in the database instead of a publish at each of the paths that create a case (the
--      API's reports, appeals, standing, media and badge submissions; the worker's contact routing,
--      liveness, media processing, abuse restrictions and chargebacks; `create_group()`), so a path
--      added later is covered too.
--   2. The payload is the queue and the member's country only: `{"kind", "country", "n"}`, where
--      `n` is a random id for the worker's once-only publish (two worker replicas both hear every
--      notification). No case, member or content id leaves the database this way.
--   3. A prompt answer enters review when it is written pending or flagged, or moves to either from
--      another status, while not removed (A13's Prompts tab reads `moderation_status IN ('pending',
--      'flagged') AND removed_at IS NULL`). Its queue is `prompts`.
--
-- Notes
--   * pg_notify is sent at commit, once per distinct payload in a transaction, and not at all on a
--     rollback, so a listener never hears of a case that was not written.
--   * The functions are SECURITY DEFINER with a fixed search_path: a prompt answer written in a
--     member's context reads the member's country through row-level security otherwise. They read
--     users.country only and write nothing.
--   * Down: drop the three triggers and the two functions.

CREATE OR REPLACE FUNCTION moderation_cases_announce()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('admin_queue_changed', json_build_object(
    'kind', NEW.kind::text,
    'country', NEW.country::text,
    'n', gen_random_uuid()
  )::text);
  RETURN NULL;
END $$;
COMMENT ON FUNCTION moderation_cases_announce() IS
  'trg_moderation_cases_announce: each new review case is announced on admin_queue_changed as its queue (kind) and country, with a random id for a once-only publish; the worker relays it to the admin stream as queue.counts (0347, P-1248, TRX-1022).';
REVOKE ALL ON FUNCTION moderation_cases_announce() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_moderation_cases_announce ON moderation_cases;
CREATE TRIGGER trg_moderation_cases_announce AFTER INSERT ON moderation_cases
  FOR EACH ROW EXECUTE FUNCTION moderation_cases_announce();

CREATE OR REPLACE FUNCTION prompt_answers_announce()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('admin_queue_changed', json_build_object(
    'kind', 'prompts',
    'country', (SELECT u.country::text FROM users u WHERE u.id = NEW.user_id),
    'n', gen_random_uuid()
  )::text);
  RETURN NULL;
END $$;
COMMENT ON FUNCTION prompt_answers_announce() IS
  'trg_prompt_answers_announce_*: a prompt answer that enters review (written pending or flagged, or moved to either, while not removed) is announced on admin_queue_changed as queue prompts and the member''s country, with a random id for a once-only publish (0347, P-1248, TRX-1022).';
REVOKE ALL ON FUNCTION prompt_answers_announce() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_prompt_answers_announce_insert ON prompt_answers;
CREATE TRIGGER trg_prompt_answers_announce_insert AFTER INSERT ON prompt_answers
  FOR EACH ROW
  WHEN (NEW.moderation_status IN ('pending', 'flagged') AND NEW.removed_at IS NULL)
  EXECUTE FUNCTION prompt_answers_announce();

DROP TRIGGER IF EXISTS trg_prompt_answers_announce_update ON prompt_answers;
CREATE TRIGGER trg_prompt_answers_announce_update AFTER UPDATE OF moderation_status ON prompt_answers
  FOR EACH ROW
  WHEN (NEW.moderation_status IN ('pending', 'flagged') AND NEW.removed_at IS NULL
        AND OLD.moderation_status IS DISTINCT FROM NEW.moderation_status)
  EXECUTE FUNCTION prompt_answers_announce();
