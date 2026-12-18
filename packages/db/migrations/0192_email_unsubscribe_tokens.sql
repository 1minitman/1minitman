-- 0192 · MOD-11-API-followup-email-unsubscribe (P-0560; TRX-386): the member e-mail unsubscribe
-- under /public/v1 (GAP-MOD11-06, settled by TRX-021), as ruled by api-coordinator on 17 Dec 2026.
-- Phase: expand.
--
-- 1. `email_unsubscribe_tokens`: one row per issued unsubscribe link. Only the SHA-256 of the
--    token is stored, never the token. A token names one member and one category and is valid
--    until `expires_at`; using it again is not an error (RFC 8058 one-click must be idempotent).
--    No app role writes the table: RLS is forced with no policy and roles.sql revokes every grant
--    but SELECT for app_worker (BYPASSRLS; its purge checks). Removing a member takes its links
--    by ON DELETE CASCADE, which runs as the table's owner. Links are issued and read for a
--    member only through the three functions below.
-- 2. `issue_email_unsubscribe_token(user, category, token_hash)`: the worker's call when it sends
--    a mail that carries the link. Refuses a transactional category and a category whose e-mail
--    channel an active template requires (MOD-11 rule 5), so a link can never switch off
--    billing, security or safety mail. Drops the member's expired tokens on the way.
--    Nothing calls it yet: wiring List-Unsubscribe into deliver and broadcasts is GAP-MOD11-07.
-- 3. `email_unsubscribe_target(token_hash)`: the member and category of a live token, or no row
--    for an unknown or expired one (the API answers both the same way).
-- 4. `suppress_marketing_email(user)`: adds the member's address to `email_suppressions` with
--    `unsubscribe_marketing` (GAP-MOD11-06). An existing row keeps its reason, so a hard bounce or
--    a complaint is never downgraded. Member context only, the same actor guard as 0007.
-- 5. `notifications.unsubscribe_token_days` = 60 (remote_config, group notifications): how long a
--    link works after it is issued. A coordinator value (at least the 30 days a link must keep
--    working after a send); the owner may change it (GAP-MOD11-81).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007 and 0153.
--   * Safe to run a second time: IF NOT EXISTS, CREATE OR REPLACE and ON CONFLICT DO NOTHING.

CREATE TABLE IF NOT EXISTS email_unsubscribe_tokens (
  token_hash   sha256_hash PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_key text NOT NULL REFERENCES notification_categories(key),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idx_email_unsubscribe_tokens_user
  ON email_unsubscribe_tokens (user_id, expires_at);
COMMENT ON TABLE email_unsubscribe_tokens IS
  'P-0560 member e-mail unsubscribe links: SHA-256 of the token only, one member and category each, valid until expires_at. Reached only through issue_email_unsubscribe_token, email_unsubscribe_target. PII: none.';
ALTER TABLE email_unsubscribe_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_unsubscribe_tokens FORCE ROW LEVEL SECURITY;

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('notifications.unsubscribe_token_days', '60', 'int',
   'How long a member e-mail unsubscribe link works after it is issued', false, 'TRX-386', 30, 365,
   'days', 'notifications')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION issue_email_unsubscribe_token(p_user uuid, p_category text, p_token_hash sha256_hash)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_transactional boolean;
  v_days int;
  v_expires timestamptz;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'worker context required' USING ERRCODE = '42501';
  END IF;
  SELECT c.is_transactional INTO v_transactional FROM notification_categories c WHERE c.key = p_category;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown category' USING ERRCODE = '22023';
  END IF;
  IF v_transactional OR EXISTS (
       SELECT 1 FROM notification_templates t
        WHERE t.category_key = p_category AND t.is_active
          AND 'email'::notif_channel_t = ANY (t.required_channels)) THEN
    RAISE EXCEPTION 'category e-mail is required' USING ERRCODE = '22023';
  END IF;
  SELECT r.value::int INTO v_days FROM remote_config r WHERE r.key = 'notifications.unsubscribe_token_days';
  v_expires := now() + make_interval(days => coalesce(v_days, 60));
  DELETE FROM email_unsubscribe_tokens WHERE user_id = p_user AND expires_at <= now();
  INSERT INTO email_unsubscribe_tokens (token_hash, user_id, category_key, expires_at)
  VALUES (p_token_hash, p_user, p_category, v_expires);
  RETURN v_expires;
END;
$$;
REVOKE ALL ON FUNCTION issue_email_unsubscribe_token(uuid, text, sha256_hash) FROM PUBLIC;

CREATE OR REPLACE FUNCTION email_unsubscribe_target(p_token_hash sha256_hash)
RETURNS TABLE (user_id uuid, category_key text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.user_id, t.category_key FROM email_unsubscribe_tokens t
   WHERE t.token_hash = p_token_hash AND t.expires_at > now();
$$;
REVOKE ALL ON FUNCTION email_unsubscribe_target(sha256_hash) FROM PUBLIC;

CREATE OR REPLACE FUNCTION suppress_marketing_email(p_user uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  INSERT INTO email_suppressions (email, reason)
  SELECT u.email, 'unsubscribe_marketing' FROM users u WHERE u.id = p_user
  ON CONFLICT (email) DO NOTHING;
END;
$$;
REVOKE ALL ON FUNCTION suppress_marketing_email(uuid) FROM PUBLIC;
