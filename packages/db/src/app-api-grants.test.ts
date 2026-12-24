import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// P-0959 (TRX-734, GAP-MOD18-23; coordinator, 24 Dec 2026). roles.sql grants the app logins every
// table in `public` (`ON ALL TABLES`, and ALTER DEFAULT PRIVILEGES for tables made later), so a new
// admin-only or worker-only table is open to the member API unless someone remembers to revoke it.
// The default stays; this test catches the next one at review: every table or view the member API's
// login (app_api) can reach, by a table privilege or a column one, has row security on or is on the
// allow-list below with what the member API needs and why. An entry that no longer applies fails
// too, so the list stays exact. `needs` records the privileges the member API uses; P-0962 (TRX-737)
// asserts them exactly and revokes the rest. Partitions follow their parent (roles.sql L2).
const ALLOW: Record<string, { needs: string; why: string }> = {
  abuse_rule_failures: {
    needs: 'I',
    why: 'member abuse-rule evaluator logs rule failures (safety/abuse-store.ts)',
  },
  abuse_rule_hits: {
    needs: 'I',
    why: 'member abuse-rule evaluator records matches (safety/abuse-store.ts)',
  },
  abuse_rules: { needs: 'S', why: 'member text filter and rule pack read the active rules' },
  account_lockouts: { needs: 'I', why: 'credential core records lockouts (credential-store.ts)' },
  account_restrictions: {
    needs: 'S',
    why: 'member guard, standing and entitlements read live restrictions; base of v_member_entitlements',
  },
  age_gate_blocks: {
    needs: 'S,I,U',
    why: 'sign-up reads and onboarding upserts the under-age device block',
  },
  analytics_events: {
    needs: 'I, column S(id)',
    why: 'POST /v1/events and the trial event insert (INSERT ... RETURNING id)',
  },
  api_request_ip_rollups: {
    needs: 'column grants',
    why: 'request metrics flusher upsert (postgres-metrics-sink.ts)',
  },
  api_request_rollups: {
    needs: 'column grants',
    why: 'request metrics flusher upsert (postgres-metrics-sink.ts)',
  },
  api_request_samples: {
    needs: 'column I',
    why: 'request metrics samples (postgres-metrics-sink.ts)',
  },
  app_environment: {
    needs: 'S',
    why: 'start-up check and the invoker app_env() read the environment row',
  },
  app_versions: { needs: 'S', why: 'GET /v1/config: minimum and latest app version' },
  appeals: {
    needs: 'S,I,U',
    why: 'POST /v1/appeals and the account status read; appeal_evidence policy subquery',
  },
  beta_invites: {
    needs: 'S,U',
    why: 'redeem_beta_invite() is an invoker function (P-0962 makes it SECURITY DEFINER)',
  },
  cities: { needs: 'S', why: 'city catalogue, location set-up and discovery' },
  consent_receipts: { needs: 'S,I', why: 'website cookie consent receipts' },
  contact_submissions: { needs: 'S,I,U', why: 'public contact form' },
  countries: { needs: 'S', why: 'country catalogue: config, plan choices, phone step' },
  decision_reasons: { needs: 'S', why: 'member standing shows the reason category and message' },
  devices: { needs: 'S,I,U', why: 'member sign-in device registry' },
  entitlement_grants: {
    needs: 'S',
    why: 'trial eligibility; the invoker role_after_lapse() lapse preview',
  },
  entitlement_matrix_version: {
    needs: 'S',
    why: 'entitlement cache version (postgresEntitlementSource)',
  },
  feature_flag_overrides: { needs: 'S', why: 'per-member flag overrides in /v1/config' },
  feature_flags: { needs: 'S', why: 'flags for /v1/config and Spotlight' },
  geography_columns: { needs: 'extension', why: 'PostGIS catalogue view, owned by the extension' },
  geometry_columns: { needs: 'extension', why: 'PostGIS catalogue view, owned by the extension' },
  help_articles: { needs: 'S,U', why: 'member help centre and its view counter' },
  help_categories: { needs: 'S', why: 'member help centre' },
  i18n_publishes: { needs: 'S', why: 'latest published catalogue' },
  i18n_strings: { needs: 'S', why: 'published copy reads' },
  in_app_announcements: { needs: 'S', why: 'member announcements' },
  industries: { needs: 'S', why: 'industry catalogue and profile validation' },
  international_countries: { needs: 'S,I,D', why: 'member international country picks' },
  ip_access_rules: { needs: 'column S', why: 'IP rule check (postgresIpRuleLoader)' },
  languages: { needs: 'S', why: 'language catalogue' },
  lapse_choices: { needs: 'S,I,D', why: 'member lapse choice (replaced by delete and insert)' },
  legal_documents: {
    needs: 'S',
    why: 'legal documents shown, consent checks; consents_add policy subquery',
  },
  login_attempts: { needs: 'I', why: 'sign-in attempt log' },
  maintenance_windows: { needs: 'S', why: 'maintenance banner and read-only gate' },
  message_effects: { needs: 'S', why: 'message effects catalogue' },
  moderation_actions: { needs: 'S', why: 'member standing shows warnings' },
  moderation_cases: {
    needs: 'S,I,U',
    why: 'member reports, appeals, media and badge submissions open cases',
  },
  new_device_challenges: { needs: 'S,I,U', why: 'new-device challenge at sign-in' },
  newsletter_subscribers: { needs: 'S,I,U', why: 'website newsletter double opt-in' },
  notification_categories: { needs: 'S', why: 'notification preference categories' },
  notification_preferences: { needs: 'S,I,U', why: 'member notification switches' },
  notification_templates: { needs: 'S', why: 'notification outbox template lookup' },
  notifications: { needs: 'S,I', why: 'member transactions write the notification outbox' },
  oauth_identities: { needs: 'S,I,U', why: 'Google and Apple sign-in links' },
  option_sets: { needs: 'S', why: 'profile option catalogue; profile_answers policy subquery' },
  options: { needs: 'S', why: 'profile option catalogue' },
  otp_challenges: { needs: 'S,I,U', why: 'one-time codes' },
  partner_preference_languages: { needs: 'S,I,D', why: 'partner preferences (delete and insert)' },
  partner_preference_options: { needs: 'S,I,D', why: 'partner preferences (delete and insert)' },
  partner_preference_sections: { needs: 'S,I,D', why: 'partner preferences (delete and insert)' },
  password_credentials: { needs: 'S,I,U,D', why: 'member password credential lifecycle' },
  password_resets: { needs: 'S,I,U', why: 'password reset' },
  pending_actions: { needs: 'S,I,U,D', why: 'member resume state' },
  phone_numbers: { needs: 'S,I,U', why: 'member phone verification and sign-in' },
  plan_compare_rows: { needs: 'S', why: 'plans compare table' },
  plans: { needs: 'S', why: 'plans; the invoker role_after_lapse() lapse preview' },
  prices: { needs: 'S', why: 'plan prices and web checkout' },
  products: {
    needs: 'S',
    why: 'plans, billing and badge payment; badge_applications policy subquery',
  },
  prompts: { needs: 'S', why: 'prompt catalogue' },
  push_tokens: { needs: 'S,I,U,D', why: 'member push token register and forget' },
  rate_limit_policies: { needs: 'S', why: 'rate-limit policy load' },
  refresh_tokens: { needs: 'S,I,U', why: 'member refresh-token rotation' },
  refunds: { needs: 'S', why: 'badge refund status shown to the member' },
  remote_config: { needs: 'column S', why: 'remote config reads' },
  report_reasons: { needs: 'S', why: 'report reasons catalogue' },
  reports: { needs: 'S,I,U', why: 'member reports; report_evidence policy subquery' },
  risk_devices: { needs: 'S', why: 'device-ban check at sign-in and refresh' },
  role_entitlements: { needs: 'S', why: 'entitlement matrix reads; base of v_member_entitlements' },
  safety_briefing_acks: { needs: 'S,I', why: 'safety briefing acknowledgement' },
  sessions: { needs: 'S,I,U', why: 'member sessions' },
  site_settings: { needs: 'S', why: 'site and app config' },
  spatial_ref_sys: {
    needs: 'S',
    why: 'PostGIS spatial reference table the geography functions consult',
  },
  trust_signals: { needs: 'I', why: 'report trust signals (trust-signals.ts)' },
  upgrade_progress: { needs: 'S,I', why: 'upgrade flow progress' },
  user_settings: { needs: 'S,I,U', why: 'member settings' },
  users: {
    needs: 'D',
    why: 'under-age account removal (onboarding-store.ts); other columns are column grants',
  },
  v_chat_list: { needs: 'S', why: 'chats list (security_invoker view)' },
  v_current_consents: { needs: 'S', why: 'current consents (security_invoker view)' },
  v_fresh_matches: { needs: 'S', why: 'fresh matches (security_invoker view)' },
  v_likes_received: { needs: 'S', why: 'likes received (security_invoker view)' },
  v_member_entitlements: { needs: 'S', why: 'member entitlements (security_invoker view)' },
  v_unread_counts: {
    needs: 'S',
    why: 'member view (security_invoker, scoped by the table policies) the 0071 and 0262 tests keep readable; not read by the API today',
  },
  venues: { needs: 'S', why: 'venue search and meet-up details' },
  vibe_tags: { needs: 'S', why: 'vibe tag catalogue' },
  web_uploads: { needs: 'S,I,U', why: 'website upload slots and attachment' },
  webhook_events: { needs: 'S,I,U', why: 'inbound webhook ledger' },
};

/** Migration 0267's objects: no app_api privilege at all. */
const REVOKED = [
  'admin_audit_log',
  'billing_credits',
  'broadcast_campaigns',
  'carrier_checks',
  'disputes',
  'email_suppressions',
  'entitlements',
  'feature_waitlist',
  'identity_links',
  'invoice_counter',
  'job_run_requests',
  'legal_holds',
  'moderation_case_watchers',
  'notification_push_tickets',
  'offer_campaigns',
  'offer_code_pools',
  'payouts',
  'reconciliation_items',
  'reconciliation_runs',
  'risk_ips',
  'role_history',
  'trusted_contact_messages',
  'vendor_health_checks',
  'worker_jobs',
  'v_admin_effective_permissions',
  'v_admin_mfa_gaps',
  'v_offer_pool_stock',
  'v_public_plan_prices',
  'v_role_drift',
];

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

describe.skipIf(!ready)('app_api reaches only row-secured or allow-listed objects (P-0959)', () => {
  const migrator = postgres(url ?? '', { max: 1 });
  afterAll(() => migrator.end());

  test('every object app_api can read or change has row security on or a stated reason', async () => {
    const rows = await migrator<{ name: string }[]>`
      SELECT c.relname AS name
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'm', 'p') AND NOT c.relispartition
         AND NOT c.relrowsecurity
         AND (has_table_privilege('app_api', c.oid, 'SELECT, INSERT, UPDATE, DELETE')
              OR has_any_column_privilege('app_api', c.oid, 'SELECT, INSERT, UPDATE'))
       ORDER BY 1`;
    const reached = rows.map((row) => row.name);
    expect({
      unlisted: reached.filter((name) => !(name in ALLOW)),
      stale: Object.keys(ALLOW).filter((name) => !reached.includes(name)),
    }).toEqual({ unlisted: [], stale: [] });
  });

  test('the 29 objects of migration 0267 are closed to app_api', async () => {
    const [row] = await migrator<{ open: string[] }[]>`
      SELECT coalesce(array_agg(c.relname::text ORDER BY c.relname), '{}') AS open
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY(${REVOKED})
         AND (has_table_privilege('app_api', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
              OR has_any_column_privilege('app_api', c.oid, 'SELECT, INSERT, UPDATE'))`;
    expect(row!.open).toEqual([]);
  });
});
