-- Migration 0267 (P-0959, TRX-734; GAP-MOD18-23; coordinator, 24 Dec 2026): the member API's
-- login (app_api) loses every privilege on 29 tables and views it never uses. Each has row security
-- off, and the blanket `ON ALL TABLES` grant in roles.sql had given app_api SELECT, INSERT, UPDATE
-- and DELETE on it; only the admin API (app_admin_api) and the worker (app_worker) use them, or no
-- one. roles.sql makes the same revoke after its blanket grant, so every later roles run keeps it;
-- this file applies it where the roles step has already run. REVOKE only: no grant changes.
-- Guarded, as a migration may run before the roles exist (CI's clean database).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    REVOKE ALL ON admin_audit_log, billing_credits, broadcast_campaigns, carrier_checks, disputes,
                  email_suppressions, entitlements, feature_waitlist, identity_links, invoice_counter,
                  job_run_requests, legal_holds, moderation_case_watchers, notification_push_tickets,
                  offer_campaigns, offer_code_pools, payouts, reconciliation_items, reconciliation_runs,
                  risk_ips, role_history, trusted_contact_messages, vendor_health_checks, worker_jobs,
                  v_admin_effective_permissions, v_admin_mfa_gaps, v_offer_pool_stock,
                  v_public_plan_prices, v_role_drift
      FROM app_api;
  END IF;
END $$;
