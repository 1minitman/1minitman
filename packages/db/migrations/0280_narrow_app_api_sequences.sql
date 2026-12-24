-- Migration 0280 (P-0976, TRX-751; GAP-MOD00-99; coordinator, 24 Dec 2026): the member API's login
-- (app_api) holds exactly the sequence privileges it uses. roles.sql grants every app login USAGE
-- and SELECT on every sequence in `public` (`ON ALL SEQUENCES`, and the default privileges); app_api
-- needs USAGE only on the six serial defaults its own direct inserts evaluate (event and request-
-- sample ids; the appeal, contact, report and privacy-request references) and SELECT on none: no
-- member code reads currval or lastval. An identity column needs no sequence privilege to insert;
-- the support-ticket and safety-escalation references are drawn by SECURITY DEFINER functions,
-- which run as the owner. `app-api-grants.test.ts` asserts every sequence exactly; P-0976's entry
-- records the trace. roles.sql makes the same revokes after its blanket grant, so every later
-- roles run keeps them. REVOKE only; guarded, as a migration may run before the roles exist.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    REVOKE ALL ON SEQUENCE abuse_rule_failures_id_seq, abuse_rule_hits_id_seq, admin_audit_log_id_seq,
                          admin_login_attempts_id_seq, cities_id_seq, edge_security_events_id_seq,
                          help_categories_id_seq, industries_id_seq, job_application_ref_seq,
                          journal_categories_id_seq, legal_hold_ref_seq, login_attempts_id_seq,
                          options_id_seq, products_id_seq, prompts_id_seq, reaction_history_id_seq,
                          refund_ref_seq, role_history_id_seq, safety_escalation_ref_seq,
                          subscription_events_id_seq, support_ticket_ref_seq, trust_signals_id_seq,
                          vendor_health_checks_id_seq, vibe_tags_id_seq
      FROM app_api;
    REVOKE SELECT ON SEQUENCE analytics_events_id_seq, api_request_samples_id_seq, appeal_ref_seq, contact_public_ref_seq,
                              privacy_request_ref_seq, report_public_ref_seq
      FROM app_api;
  END IF;
END $$;
