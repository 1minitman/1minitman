-- 0262 · P-0929 (TRX-704), as ruled by api-coordinator on 24 Dec 2026.
-- Phase: expand; two views and one function replaced, no table change.
--
-- A Direct Spec or DM request stays `pending` after its `expires_at` (T-7, `dm_request.expiry_days`):
-- nothing moves it to `expired`. So the likes tab counted an expired Direct Spec, and the H7
-- requests badge an expired request, for ever. Both views now count a pending request only while
-- `expires_at` is in the future.
--
-- 1. `v_likes_received` (0001; `security_invoker` since 0071 and 0075): its `direct` arm adds
--    `AND d.expires_at > now()`. Its other arm and its columns are unchanged.
-- 2. `v_unread_counts` (0001; `security_invoker` since 0071): `requests_pending` adds the same
--    condition. `likes_new` reads `v_likes_received`, so it follows (1).
--
-- Diff against 0001's bodies (nothing else changed them since):
--   v_likes_received:  FROM dm_requests d WHERE d.kind = 'direct_spec' AND d.status = 'pending'
--                    + AND d.expires_at > now()
--   v_unread_counts:   (SELECT count(*) FROM dm_requests d WHERE d.recipient_id = u.id AND d.status = 'pending'
--                    + AND d.expires_at > now()) AS requests_pending
--
-- 3. `submit_story` (0261, P-0913; review record points of #895):
--      * two shares naming the same address at the same moment are taken one after the other: a
--        transaction-scoped advisory lock per address (the lower hash first, so two shares naming
--        the same pair in opposite order cannot deadlock). Without it both could pass the
--        pending-link check before either wrote, and the address would get two links;
--      * a suppressed share's reference comes from `contact_public_ref_seq`, as a real one's does,
--        so it can never equal a real submission's reference (the honeypot's decoy, made before
--        the database is reached, stays a random number in the same shape).
--    Its signature, grants and every other line are 0261's.
--
-- Run notes
--   * CREATE OR REPLACE VIEW keeps each view's grants; `security_invoker` is set again below.
--   * Safe to run a second time.
--   * Down: re-create both views from 0001's bodies and set `security_invoker` again; re-run
--     0261's section 4 for `submit_story`.

CREATE OR REPLACE VIEW v_likes_received WITH (security_invoker = true) AS
SELECT r.target_id AS user_id, r.actor_id AS from_user_id, r.kind::text AS kind, r.created_at, r.seen_by_target_at
FROM reactions r
WHERE r.kind IN ('like','somewhat') AND r.undone_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM reactions back WHERE back.actor_id = r.target_id AND back.target_id = r.actor_id AND back.undone_at IS NULL)
UNION ALL
SELECT d.recipient_id, d.sender_id, 'direct', d.created_at, d.responded_at
FROM dm_requests d WHERE d.kind = 'direct_spec' AND d.status = 'pending' AND d.expires_at > now();
COMMENT ON VIEW v_likes_received IS 'D7 "Liked you" grid and D7F kind filter (like, somewhat, direct) with counts; blurred for BASIC. Excludes people you already reacted to, and a Direct Spec past its expires_at (P-0929, migration 0262).';

CREATE OR REPLACE VIEW v_unread_counts WITH (security_invoker = true) AS
SELECT u.id AS user_id,
  (SELECT count(*) FROM conversation_participants cp WHERE cp.user_id = u.id AND cp.unread_count > 0 AND cp.hidden_at IS NULL) AS chats_unread,
  (SELECT count(*) FROM inbox_items i WHERE i.user_id = u.id AND i.read_at IS NULL) AS activity_unread,
  (SELECT count(*) FROM dm_requests d WHERE d.recipient_id = u.id AND d.status = 'pending' AND d.expires_at > now()) AS requests_pending,
  (SELECT count(*) FROM v_likes_received l WHERE l.user_id = u.id AND l.seen_by_target_at IS NULL) AS likes_new
FROM users u;
COMMENT ON VIEW v_unread_counts IS 'Tab badges (Likes 12, Chats 2), D16 unread, H7 requests. Call with WHERE user_id = $1; cached in Redis badge:{user_id}. A request past its expires_at is not counted (P-0929, migration 0262).';

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION submit_story(
  p_id uuid, p_partner1_id uuid, p_partner2_id uuid, p_input jsonb,
  p_partner1_email_enc bytea, p_partner2_email_enc bytea,
  p_partner1_email_hash sha256_hash, p_partner2_email_hash sha256_hash,
  p_partner1_token_hash sha256_hash, p_partner2_token_hash sha256_hash,
  p_ip_prefix cidr, p_payload_enc bytea)
RETURNS TABLE (outcome text, reference text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_reference text;
BEGIN
  IF p_id IS NULL OR p_partner1_id IS NULL OR p_partner2_id IS NULL OR p_input IS NULL
     OR p_partner1_email_enc IS NULL OR p_partner2_email_enc IS NULL
     OR p_partner1_email_hash IS NULL OR p_partner2_email_hash IS NULL
     OR p_partner1_token_hash IS NULL OR p_partner2_token_hash IS NULL
     OR p_partner1_email_hash = p_partner2_email_hash
     OR p_partner1_token_hash = p_partner2_token_hash
     OR p_id IN (p_partner1_id, p_partner2_id) OR p_partner1_id = p_partner2_id
     OR jsonb_typeof(p_input) <> 'object'
     OR jsonb_typeof(p_input -> 'partner1_name') <> 'string'
     OR jsonb_typeof(p_input -> 'partner1_email') <> 'string'
     OR jsonb_typeof(p_input -> 'partner2_name') <> 'string'
     OR jsonb_typeof(p_input -> 'how_you_met') <> 'string'
     OR jsonb_typeof(p_input -> 'locale') <> 'string' THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;

  -- P-0929: two shares naming one address at once are taken one after the other, so the check
  -- below sees the first one's rows (each address's lock, the lower hash first: no deadlock).
  PERFORM pg_advisory_xact_lock(hashtextextended('story_consents:' || encode(least(p_partner1_email_hash::bytea, p_partner2_email_hash::bytea), 'hex'), 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('story_consents:' || encode(greatest(p_partner1_email_hash::bytea, p_partner2_email_hash::bytea), 'hex'), 0));

  -- H2: an address with a pending link gets no second one; nothing is written.
  IF EXISTS (SELECT 1 FROM public.story_consents c
              WHERE c.email_hash IN (p_partner1_email_hash, p_partner2_email_hash)
                AND c.confirm_token_hash IS NOT NULL AND c.confirmed_at IS NULL
                AND c.withdrawn_at IS NULL
                AND c.created_at > now() - make_interval(days => config_int('stories.confirm_token_days', 7))) THEN
    -- P-0929: the answer's reference is drawn from the real sequence, so it is shaped like any
    -- other and never one a real submission holds (a gap in the sequence is ordinary).
    RETURN QUERY SELECT 'suppressed'::text, 'W-' || nextval('contact_public_ref_seq');
    RETURN;
  END IF;

  INSERT INTO public.contact_submissions
    (id, kind, name, email, message, payload_enc, source_page, locale, ip_prefix, retention_until)
  VALUES
    (p_id, 'story', p_input ->> 'partner1_name', lower(btrim(p_input ->> 'partner1_email')),
     p_input ->> 'how_you_met', p_payload_enc, '/stories/share', (p_input ->> 'locale')::app_locale,
     p_ip_prefix, now() + make_interval(months => config_int('contact.retention_months', 24)))
  RETURNING contact_submissions.reference INTO v_reference;

  INSERT INTO public.story_consents
    (id, submission_id, partner_no, first_name, email_enc, email_hash, confirm_token_hash)
  VALUES
    (p_partner1_id, p_id, 1, p_input ->> 'partner1_name', p_partner1_email_enc,
     p_partner1_email_hash, p_partner1_token_hash),
    (p_partner2_id, p_id, 2, p_input ->> 'partner2_name', p_partner2_email_enc,
     p_partner2_email_hash, p_partner2_token_hash);

  RETURN QUERY SELECT 'submitted'::text, v_reference;
END;
$$;
REVOKE ALL ON FUNCTION submit_story(uuid, uuid, uuid, jsonb, bytea, bytea, sha256_hash, sha256_hash,
  sha256_hash, sha256_hash, cidr, bytea) FROM PUBLIC;
COMMENT ON FUNCTION submit_story(uuid, uuid, uuid, jsonb, bytea, bytea, sha256_hash, sha256_hash,
  sha256_hash, sha256_hash, cidr, bytea) IS
  'P-0913 (TRX-688, [WEB W27]; review of #895; P-0929): a website story share, taken one at a time per address. suppressed, writing nothing and answering a fresh W-n from the reference sequence, while either address already has a pending W08 link (unconfirmed, not withdrawn, not expired); else writes the contact_submissions row (kind story, W-n) and two story_consents rows, each unconfirmed and holding its partner''s W08 token hash. Addresses arrive sealed and hashed; the two must differ. Member API only (the route runs the public form pipeline first).';
