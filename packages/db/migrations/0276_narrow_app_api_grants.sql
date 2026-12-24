-- Migration 0276 (P-0962, TRX-737; coordinator, 24 Dec 2026): the member API's login (app_api) holds
-- exactly the privileges it uses on each object of P-0959's allow-list (row security off). The
-- blanket `ON ALL TABLES` grant in roles.sql gives app_api SELECT, INSERT, UPDATE and DELETE on
-- every table; on 72 of them app_api uses less, and the rest is revoked here. Each object's use is
-- recorded, and asserted exactly, in `packages/db/src/app-api-grants.test.ts`; P-0962's entry
-- lists how each was traced, indirect uses included (invoker functions, invoker triggers, row
-- policies, security_invoker views, column defaults). roles.sql makes the same revokes after its
-- blanket grant, so every later roles run keeps them. Partitions follow their parent (L2).
--
-- redeem_beta_invite() becomes SECURITY DEFINER so app_api needs no privilege on beta_invites:
-- the body is 0001's, unchanged but for one guard: the member redeems only for themselves
-- (p_user must be app.user_id, set by withMemberTx on the sign-up path; else 42501, as 0007's
-- actor guards). EXECUTE is revoked from PUBLIC and granted to app_api only.
--
-- REVOKE only, besides that function. The role statements are guarded, as a migration may run
-- before the roles exist (CI's clean database).

CREATE OR REPLACE FUNCTION redeem_beta_invite(p_code_hash bytea, p_user uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid; v_status text; v_exp timestamptz;
BEGIN
  -- P-0962: a member redeems an invite only for their own account.
  IF p_user IS DISTINCT FROM app_current_user_id() THEN
    RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT id, status, expires_at INTO v_id, v_status, v_exp FROM beta_invites WHERE code_hash = p_code_hash::sha256_hash FOR UPDATE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'beta invite not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'sent' OR v_exp <= now() THEN
    RAISE EXCEPTION 'beta invite is % and cannot be used', CASE WHEN v_status = 'sent' THEN 'expired' ELSE v_status END USING ERRCODE = '23514';
  END IF;
  UPDATE beta_invites SET status = 'redeemed', redeemed_by = p_user, redeemed_at = now() WHERE id = v_id;
  RETURN v_id;
END $$;
COMMENT ON FUNCTION redeem_beta_invite(bytea, uuid) IS 'v3.4 W5 single-use redemption of a closed-beta invite at sign-up (OD-09): row-locked; refuses unknown, used, revoked or expired codes. P-0962: SECURITY DEFINER, for the calling member only (p_user = app.user_id, else 42501).';
REVOKE ALL ON FUNCTION redeem_beta_invite(bytea, uuid) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION redeem_beta_invite(bytea, uuid) TO app_api;
    REVOKE ALL ON beta_invites FROM app_api;
    REVOKE INSERT, UPDATE, DELETE ON abuse_rules, account_restrictions, app_versions, cities, countries, decision_reasons,
                                    feature_flag_overrides, feature_flags, help_categories,
                                    i18n_publishes, i18n_strings, in_app_announcements,
                                    industries, languages, legal_documents, maintenance_windows,
                                    message_effects, notification_categories,
                                    notification_templates, option_sets, options,
                                    plan_compare_rows, plans, prices, products, prompts,
                                    rate_limit_policies, refunds, report_reasons, risk_devices,
                                    role_entitlements, site_settings, v_chat_list,
                                    v_current_consents, v_fresh_matches, v_likes_received,
                                    v_member_entitlements, v_unread_counts, venues, vibe_tags
      FROM app_api;
    REVOKE SELECT, UPDATE, DELETE ON abuse_rule_failures, account_lockouts, login_attempts
      FROM app_api;
    REVOKE INSERT, DELETE ON help_articles
      FROM app_api;
    REVOKE SELECT, DELETE ON abuse_rule_hits
      FROM app_api;
    REVOKE UPDATE, DELETE ON notifications, safety_briefing_acks, upgrade_progress
      FROM app_api;
    REVOKE DELETE ON age_gate_blocks, appeals, contact_submissions, devices, moderation_cases,
                    new_device_challenges, newsletter_subscribers, notification_preferences,
                    oauth_identities, otp_challenges, password_resets, phone_numbers,
                    refresh_tokens, reports, sessions, user_settings, web_uploads,
                    webhook_events
      FROM app_api;
    REVOKE INSERT ON moderation_actions
      FROM app_api;
    REVOKE UPDATE ON international_countries, lapse_choices, partner_preference_languages,
                    partner_preference_options, partner_preference_sections
      FROM app_api;
  END IF;
END $$;
