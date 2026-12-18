-- 0196 · MOD-16-API-04 (P-0624; TRX-407; coordinator rulings of 16 Dec 2026, Q1–Q11): member
-- deletion and Keep (AS2–AS5), and the console's "Erase now" (A36). Phase: expand. One column and
-- two functions are added, two CHECKs are replaced by wider ones, and `account_deletions` goes
-- under row-level security. Nothing here erases anything: erasure is `erasure.run`
-- (MOD-16-WRK-02).
--
-- 1. Row-level security on account_deletions (as 0184 for privacy_requests: ENABLE, no FORCE, so
--    the table owner, the admin API and the worker, which log in with BYPASSRLS, are not limited).
--    A member reads only their own rows (`account_deletions_member_read`, app_current_user_id()).
--    No member INSERT, UPDATE or DELETE policy; roles.sql also takes those privileges back from
--    app_api, so the member API writes the table only through the two definers below.
-- 2. request_account_deletion(member, reasons, note, story, reauth_method, store_warned, source):
--    MOD-16 plan rules 13–16 ([SQL], [UF §15.16], [CN account-rules]). The member's `users` row is
--    locked; only `active` and `restricted` may ask (anything else, or a scheduled row already
--    there, raises 55000 'deletion state', which the API answers 409 `deletion_state`). The row is
--    written `scheduled` with `scheduled_for = requested_at + 14 days`, exactly as the baseline
--    CHECK states (`deletion.grace_days` is pinned to 14 by 0007 SC-04, GAP-MOD16-06), with
--    `previous_status` the status before. `users.status` becomes `deletion_pending` with
--    `deletion_scheduled_for`, and the profile is hidden with reason `deletion_pending` only when
--    it is not already hidden for another reason. `source` defaults to `member`; MOD-16-API-05
--    will call it with `privacy_request` for an `erase_account` request (plan rule 30, ruling
--    Q10). The CHECK ck_deletion_source keeps `reauth_method` set exactly for `member` rows.
--    Returns `scheduled_for`. Revoking the sessions and queueing N20 are the API's, in the same
--    transaction (rule 14).
-- 3. cancel_account_deletion(member): AS5 Keep (rule 17). The `users` row, then the scheduled
--    row, are locked. With no scheduled row (never asked, already cancelled or already executed)
--    it raises 55000. A row the console made (`admin_erase`, `admin_duplicate`) is not the
--    member's to keep and raises 55000 too (GAP-MOD16-34). The row becomes `cancelled` with
--    `cancelled_at`; `users.status` goes back to the row's `previous_status` (`active` for a row
--    written before this file, which had no writer); `deletion_scheduled_for` is cleared; the
--    profile is shown again only when its hidden reason is `deletion_pending`.
-- 4. account_deletions.previous_status (account_status_t, NULL on older rows), and the
--    reauth_method CHECK widened with `email_code`: POST /v1/auth/reauth accepts the member's
--    e-mail code as well as the password (MOD-03 rule 25), and the method is recorded (rule 13).
--    The baseline's column CHECK has PostgreSQL's generated name
--    account_deletions_reauth_method_check; it is dropped and added again under the same name.
-- 5. The schedule CHECK (ruling Q1/Q5): the baseline's table CHECK
--    (scheduled_for = requested_at + 14 days, generated name account_deletions_check) is replaced
--    by ck_deletion_schedule, which keeps the 14 days for every source but `admin_erase`. An
--    `admin_erase` row may be due earlier, from `requested_at` up to the 14 days: "Erase now" sets
--    it to the moment of approval. The approval executor of `privacy.erase_now` (the API) is the
--    only writer of `admin_erase`.
--
-- Every function is SECURITY DEFINER with the 0007 actor guard (see 0007's header): in a member
-- context the member argument must be the context's member; with no member context only a login
-- that is a member of the owning role or bypasses row-level security may call. search_path is
-- pinned to `public, pg_temp`. EXECUTE is taken from PUBLIC here and granted in roles/roles.sql.
--
-- Refusals
--   42501 actor mismatch / member context required
--   22023 bad source            request_account_deletion(): a source other than member or
--                               privacy_request (the console's sources are written by the console)
--   P0002 not found             no such member, or deleted
--   55000 deletion state        request: the status is not active or restricted, or a deletion is
--                               already scheduled; cancel: nothing scheduled, or a console row
--   23505 uq_deletion_scheduled a second scheduled row (a backstop: the user lock serialises)
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the member grants are there.
--   * No data changes. Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 4. The column and the reauth_method CHECK
-- ---------------------------------------------------------------------------------------------
ALTER TABLE account_deletions ADD COLUMN IF NOT EXISTS previous_status account_status_t;
COMMENT ON COLUMN account_deletions.previous_status IS
  'MOD-16-API-04 (0196, TRX-407): users.status when the deletion was requested; Keep (AS5) restores it. NULL on rows written before 0196.';

ALTER TABLE account_deletions
  DROP CONSTRAINT IF EXISTS account_deletions_reauth_method_check,
  ADD CONSTRAINT account_deletions_reauth_method_check
    CHECK (reauth_method IN ('password', 'google', 'apple', 'email_code'));

-- ---------------------------------------------------------------------------------------------
-- 5. The schedule CHECK
-- ---------------------------------------------------------------------------------------------
ALTER TABLE account_deletions
  DROP CONSTRAINT IF EXISTS account_deletions_check,
  DROP CONSTRAINT IF EXISTS ck_deletion_schedule,
  ADD CONSTRAINT ck_deletion_schedule
    CHECK (CASE WHEN source = 'admin_erase'
                THEN scheduled_for >= requested_at
                     AND scheduled_for <= requested_at + interval '14 days'
                ELSE scheduled_for = requested_at + interval '14 days' END);

-- The baseline CHECK must be gone, or an admin_erase row could never be due earlier: refuse to
-- go on if a CHECK other than ck_deletion_schedule still ties scheduled_for to the 14 days.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
              WHERE c.conrelid = 'public.account_deletions'::regclass AND c.contype = 'c'
                AND c.conname <> 'ck_deletion_schedule'
                AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%scheduled_for%') THEN
    RAISE EXCEPTION '0196: another CHECK on account_deletions.scheduled_for is still in place';
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 1. Row-level security
-- ---------------------------------------------------------------------------------------------
ALTER TABLE account_deletions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS account_deletions_member_read ON account_deletions;
CREATE POLICY account_deletions_member_read ON account_deletions FOR SELECT
  USING (user_id = app_current_user_id());
COMMENT ON POLICY account_deletions_member_read ON account_deletions IS
  'MOD-16-API-04 (0196): a member reads only their own deletion rows. No member INSERT, UPDATE or DELETE: request_account_deletion() and cancel_account_deletion() write for them.';

-- ---------------------------------------------------------------------------------------------
-- 2. request_account_deletion()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION request_account_deletion(
  p_member uuid,
  p_reasons text[],
  p_note text,
  p_story boolean,
  p_reauth_method text,
  p_store_warned boolean,
  p_source text DEFAULT 'member')
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_status account_status_t; v_at timestamptz := now(); v_due timestamptz;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_source IS NULL OR p_source NOT IN ('member', 'privacy_request') THEN
    RAISE EXCEPTION 'bad source' USING ERRCODE = '22023';
  END IF;

  SELECT u.status INTO v_status FROM users u
   WHERE u.id = p_member AND u.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status NOT IN ('active', 'restricted')
     OR EXISTS (SELECT 1 FROM account_deletions d
                 WHERE d.user_id = p_member AND d.status = 'scheduled') THEN
    RAISE EXCEPTION 'deletion state' USING ERRCODE = '55000';
  END IF;

  -- The baseline CHECK: scheduled_for = requested_at + 14 days (0007 SC-04 pins the key to 14).
  v_due := v_at + interval '14 days';
  INSERT INTO account_deletions (user_id, reasons, reason_note, story_opt_in, reauth_method,
                                 status, requested_at, scheduled_for, store_cancel_warned, source,
                                 previous_status)
  VALUES (p_member, COALESCE(p_reasons, '{}'), p_note, COALESCE(p_story, false), p_reauth_method,
          'scheduled', v_at, v_due, COALESCE(p_store_warned, false), p_source, v_status);

  UPDATE users SET status = 'deletion_pending', deletion_scheduled_for = v_due
   WHERE id = p_member;
  -- Rule 14: hidden at once; a profile already hidden keeps its own reason.
  UPDATE profiles SET is_hidden = true, hidden_reason = 'deletion_pending'
   WHERE user_id = p_member AND NOT is_hidden;
  RETURN v_due;
END $$;
REVOKE ALL ON FUNCTION request_account_deletion(uuid, text[], text, boolean, text, boolean, text) FROM PUBLIC;
COMMENT ON FUNCTION request_account_deletion(uuid, text[], text, boolean, text, boolean, text) IS
  'MOD-16-API-04 (0196, TRX-407): AS3 deletion request. Locks the member, refuses (55000) unless active or restricted with nothing scheduled, writes the scheduled account_deletions row (requested_at + 14 days, previous_status), sets deletion_pending and hides the profile unless hidden for another reason. Definer with the 0007 actor guard; source member (default) or privacy_request (plan rule 30).';

-- ---------------------------------------------------------------------------------------------
-- 3. cancel_account_deletion()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cancel_account_deletion(p_member uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_status account_status_t; d account_deletions%ROWTYPE;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;

  -- Lock order as request_account_deletion(): the user row, then the deletion row.
  SELECT u.status INTO v_status FROM users u
   WHERE u.id = p_member AND u.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO d FROM account_deletions
   WHERE user_id = p_member AND status = 'scheduled'
   FOR UPDATE;
  IF NOT FOUND OR v_status <> 'deletion_pending'
     OR d.source IN ('admin_erase', 'admin_duplicate') THEN
    RAISE EXCEPTION 'deletion state' USING ERRCODE = '55000';
  END IF;

  UPDATE account_deletions SET status = 'cancelled', cancelled_at = now() WHERE id = d.id;
  UPDATE users SET status = COALESCE(d.previous_status, 'active'), deletion_scheduled_for = NULL
   WHERE id = p_member;
  -- Only the hide this deletion made is undone.
  UPDATE profiles SET is_hidden = false, hidden_reason = NULL
   WHERE user_id = p_member AND hidden_reason = 'deletion_pending';
END $$;
REVOKE ALL ON FUNCTION cancel_account_deletion(uuid) FROM PUBLIC;
COMMENT ON FUNCTION cancel_account_deletion(uuid) IS
  'MOD-16-API-04 (0196, TRX-407): AS5 Keep. Refuses (55000) with no scheduled row or a console-made one; marks it cancelled, restores users.status from previous_status, clears deletion_scheduled_for and shows the profile again only when hidden for deletion_pending. Definer with the 0007 actor guard.';
