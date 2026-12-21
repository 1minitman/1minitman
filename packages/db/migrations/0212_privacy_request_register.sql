-- 0212 · MOD-16-API-05b, the A36 privacy request register (P-0703; TRX-481; GAP-MOD16-31;
-- coordinator rulings of 20 Dec 2026). Phase: expand. Merges after 0211 (#684).
--
-- 1. privacy_requests.deletion_id: the account deletion an `erase_account` request completed into
--    (rule 30): the one its completion scheduled, or the one already scheduled that it was linked
--    to (ruling b). ON DELETE SET NULL; the member's own insert policy (0184) is re-made so a
--    member can never set it.
-- 2. A new request made in the app or through the website form notifies every active holder of
--    `privacy.requests` (plan §4.2; GAP-MOD16-31): one `admin_notifications` row each, type
--    `privacy.request_created`, deduplicated on the request (`privacy.request_created:<id>`),
--    linked to `/privacy/requests/<id>`. A request the DPO logs (`email`, `admin`) notifies no one:
--    the DPO made it. The trigger function is a definer, with its search path pinned, so the member
--    login's insert (LG6) can write the staff notice it cannot read; it names no role.
-- 3. Backfill (GAP-MOD16-31: "including those opened before it lands"): every request still open
--    or in progress from the app or the form gets the same notices now. Safe to run again: the
--    dedupe key makes a second insert a no-op.
--
-- The live push to an open console tab needs an admin event hub, which does not exist yet
-- (GAP-MOD16-54): until then the notice is the bell's row only.
--
-- Run notes
--   * No data changes beyond the notices. Safe to run a second time.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE privacy_requests ADD COLUMN IF NOT EXISTS deletion_id uuid
  REFERENCES account_deletions(id) ON DELETE SET NULL;
COMMENT ON COLUMN privacy_requests.deletion_id IS
  'MOD-16-API-05b (0212, rule 30): the account deletion an erase_account request completed into (scheduled by its completion, or already scheduled and linked).';

DROP POLICY IF EXISTS privacy_requests_member_open ON privacy_requests;
CREATE POLICY privacy_requests_member_open ON privacy_requests FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND kind = 'erase_sensitive'
              AND source = 'app'
              AND status = 'open'
              AND handled_by IS NULL
              AND completed_at IS NULL
              AND identity_verified_at IS NULL
              AND rejection_reason IS NULL
              AND notes IS NULL
              AND contact_submission_id IS NULL
              AND deletion_id IS NULL
              AND evidence_media_ids = '{}');
COMMENT ON POLICY privacy_requests_member_open ON privacy_requests IS
  'MOD-16-API-02 (0184, GAP-MOD16-29), re-made by 0212: a member opens only their own erase_sensitive request from the app, in its first state (plan rule 10), never linked to a deletion. No member UPDATE or DELETE.';

-- 2 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION notify_privacy_request_officers(p_request uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
  SELECT DISTINCT u.id, 'privacy.request_created', 2,
         'Privacy request ' || pr.public_ref,
         '/privacy/requests/' || pr.id::text,
         'privacy.request_created:' || pr.id::text
    FROM privacy_requests pr
    JOIN admin_users u ON u.status = 'active'
    JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                            AND (ur.expires_at IS NULL OR ur.expires_at > now())
    JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
    JOIN admin_role_permissions rp ON rp.role_id = r.id AND rp.permission_key = 'privacy.requests'
   WHERE pr.id = p_request AND pr.source IN ('app', 'web_form')
  ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
$$;
REVOKE ALL ON FUNCTION notify_privacy_request_officers(uuid) FROM PUBLIC;
COMMENT ON FUNCTION notify_privacy_request_officers(uuid) IS
  'MOD-16-API-05b (0212, GAP-MOD16-31): one privacy.request_created notice per active holder of privacy.requests for a request made in the app or the website form; deduplicated on the request. Definer; called by the insert trigger and the backfill.';

CREATE OR REPLACE FUNCTION privacy_requests_notify() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM notify_privacy_request_officers(NEW.id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION privacy_requests_notify() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_privacy_requests_notify ON privacy_requests;
CREATE TRIGGER trg_privacy_requests_notify AFTER INSERT ON privacy_requests
  FOR EACH ROW WHEN (NEW.source IN ('app', 'web_form'))
  EXECUTE FUNCTION privacy_requests_notify();

-- 3 ------------------------------------------------------------------------------------------
SELECT notify_privacy_request_officers(pr.id)
  FROM privacy_requests pr
 WHERE pr.source IN ('app', 'web_form') AND pr.status IN ('open', 'in_progress');
