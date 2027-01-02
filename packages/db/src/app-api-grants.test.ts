import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// P-0959 (TRX-734, GAP-MOD18-23; coordinator, 24 Dec 2026). roles.sql grants the app logins every
// table in `public` (`ON ALL TABLES`, and ALTER DEFAULT PRIVILEGES for tables made later), so a new
// admin-only or worker-only table is open to the member API unless someone remembers to revoke it.
// The default stays; this test catches the next one at review: every table or view the member API's
// login (app_api) can reach, by a table privilege or a column one, has row security on or is on the
// allow-list below with what the member API needs and why. An entry that no longer applies fails
// too, so the list stays exact. P-0962 (TRX-737; migration 0276) holds each entry to exactly what the
// member API uses: `needs` is its table privileges (S, I, U, D; nothing else, never TRUNCATE,
// REFERENCES or TRIGGER) and `columns` its column privileges, both asserted exactly. Partitions carry
// their parent's (roles.sql L2). P-0962's entry records how each use was traced, indirect ones
// (invoker functions and triggers, row-policy subqueries, security_invoker views) included.
type ColumnPrivileges = Partial<Record<'SELECT' | 'INSERT' | 'UPDATE', string[]>>;
const ALLOW: Record<string, { needs: string; columns?: ColumnPrivileges; why: string }> = {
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
    needs: 'I',
    columns: { SELECT: ['id'] },
    why: 'POST /v1/events and the trial event insert (INSERT ... RETURNING id)',
  },
  api_request_ip_rollups: {
    needs: '',
    columns: {
      SELECT: [
        'bucket_start',
        'ip_prefix',
        'asn',
        'country',
        'route_key',
        'user_agent_family',
        'requests',
        'errors',
        'rate_limited',
        'status_4xx',
        'status_5xx',
        'p50_ms',
        'p95_ms',
        'p99_ms',
        'bytes_out',
      ],
      INSERT: [
        'bucket_start',
        'ip_prefix',
        'asn',
        'country',
        'route_key',
        'user_agent_family',
        'requests',
        'errors',
        'rate_limited',
        'status_4xx',
        'status_5xx',
        'p50_ms',
        'p95_ms',
        'p99_ms',
        'bytes_out',
      ],
      UPDATE: [
        'requests',
        'errors',
        'rate_limited',
        'status_4xx',
        'status_5xx',
        'p50_ms',
        'p95_ms',
        'p99_ms',
        'bytes_out',
      ],
    },
    why: 'request metrics flusher upsert (postgres-metrics-sink.ts)',
  },
  api_request_rollups: {
    needs: '',
    columns: {
      SELECT: [
        'bucket_start',
        'route_key',
        'method',
        'status_class',
        'platform',
        'country',
        'requests',
        'errors',
        'rate_limited',
        'p50_ms',
        'p95_ms',
        'p99_ms',
        'bytes_in',
        'bytes_out',
      ],
      INSERT: [
        'bucket_start',
        'route_key',
        'method',
        'status_class',
        'platform',
        'country',
        'requests',
        'errors',
        'rate_limited',
        'p50_ms',
        'p95_ms',
        'p99_ms',
        'bytes_in',
        'bytes_out',
      ],
      UPDATE: [
        'requests',
        'errors',
        'rate_limited',
        'p50_ms',
        'p95_ms',
        'p99_ms',
        'bytes_in',
        'bytes_out',
      ],
    },
    why: 'request metrics flusher upsert (postgres-metrics-sink.ts)',
  },
  api_request_samples: {
    needs: '',
    columns: {
      INSERT: [
        'at',
        'request_id',
        'route_key',
        'method',
        'status',
        'latency_ms',
        'ip_prefix',
        'platform',
        'app_version',
        'error_code',
        'asn',
        'country',
        'user_agent_family',
      ],
    },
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
  geography_columns: {
    needs: 'S,I,U,D',
    why: 'PostGIS catalogue view, owned by the extension: its grants are left as PostGIS makes them (P-0959)',
  },
  geometry_columns: {
    needs: 'S,I,U,D',
    why: 'PostGIS catalogue view, owned by the extension: its grants are left as PostGIS makes them (P-0959)',
  },
  help_articles: { needs: 'S,U', why: 'member help centre and its view counter' },
  help_categories: { needs: 'S', why: 'member help centre' },
  i18n_publishes: { needs: 'S', why: 'latest published catalogue' },
  i18n_strings: { needs: 'S', why: 'published copy reads' },
  in_app_announcements: { needs: 'S', why: 'member announcements' },
  industries: { needs: 'S', why: 'industry catalogue and profile validation' },
  international_countries: { needs: 'S,I,D', why: 'member international country picks' },
  ip_access_rules: {
    needs: '',
    columns: { SELECT: ['cidr', 'list', 'scope', 'expires_at', 'removed_at'] },
    why: 'IP rule check (postgresIpRuleLoader)',
  },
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
  remote_config: {
    needs: '',
    columns: { SELECT: ['key', 'value', 'value_type', 'is_public'] },
    why: 'remote config reads',
  },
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
    columns: {
      SELECT: [
        'id',
        'email_verified_at',
        'first_name',
        'last_name',
        'status',
        'role',
        'plan',
        'is_verified',
        'verified_at',
        'signup_path',
        'onboarding_step',
        'onboarding_completed_at',
        'locale',
        'country',
        'signup_country_hint',
        'last_active_at',
        'deletion_scheduled_for',
        'deleted_at',
        'role_recomputed_at',
        'created_at',
        'updated_at',
        'onboarding_draft',
      ],
      INSERT: [
        'id',
        'email',
        'email_verified_at',
        'first_name',
        'last_name',
        'status',
        'signup_path',
        'onboarding_step',
        'locale',
      ],
      UPDATE: [
        'email_verified_at',
        'first_name',
        'last_name',
        'onboarding_step',
        'locale',
        'country',
        'updated_at',
        'onboarding_draft',
      ],
    },
    why: 'under-age account removal (onboarding-store.ts); the member reads and writes its row through column grants',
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
  web_uploads: {
    needs: 'S,I',
    columns: { UPDATE: ['attached_to_id', 'attached_to_type'] },
    why: 'website upload slots, and the contact form attach (contact-store.ts; P-1055: never scan_status)',
  },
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

/** Migration 0276's: redeem_beta_invite() is SECURITY DEFINER, so app_api needs nothing here. */
const CLOSED_0276 = ['beta_invites'];

const LETTER: Record<string, string> = { S: 'SELECT', I: 'INSERT', U: 'UPDATE', D: 'DELETE' };
/** An entry's table privileges, in the order Postgres names them. */
const tablePrivileges = (needs: string) =>
  needs === ''
    ? []
    : needs
        .split(',')
        .map((letter) => LETTER[letter.trim()]!)
        .sort();

/**
 * P-0976 (TRX-751, GAP-MOD00-99; migration 0280): every sequence in `public`, with exactly what the
 * member API's login holds on it and why. It keeps USAGE only where its own direct inserts evaluate
 * a serial default, and SELECT nowhere (no member code reads currval or lastval). A new sequence
 * fails the test until it is listed here: with the reason app_api uses it, or with nothing and
 * revoked from app_api (a migration and roles.sql), as P-0959 asks of tables.
 */
const SEQUENCES: Record<string, { needs: '' | 'USAGE'; why: string }> = {
  abuse_rule_failures_id_seq: {
    needs: '',
    why: 'identity of abuse_rule_failures.id: an insert needs no sequence privilege',
  },
  abuse_rule_hits_id_seq: {
    needs: '',
    why: 'identity of abuse_rule_hits.id: an insert needs no sequence privilege',
  },
  admin_audit_chain_seq: {
    needs: '',
    why: 'used only by admin_audit_chain(), on a table app_api does not insert into',
  },
  admin_audit_log_id_seq: {
    needs: '',
    why: 'default of admin_audit_log, which app_api does not insert into',
  },
  admin_login_attempts_id_seq: {
    needs: '',
    why: 'identity of admin_login_attempts.id: an insert needs no sequence privilege',
  },
  analytics_events_id_seq: {
    needs: 'USAGE',
    why: 'the id default of analytics_events (POST /v1/events, the trial event insert)',
  },
  api_request_samples_id_seq: {
    needs: 'USAGE',
    why: 'the id default of api_request_samples (the request metrics sink)',
  },
  appeal_ref_seq: {
    needs: 'USAGE',
    why: "appeals.public_ref's default (standing-store's appeal insert)",
  },
  cities_id_seq: { needs: '', why: 'identity of cities.id: an insert needs no sequence privilege' },
  contact_public_ref_seq: {
    needs: 'USAGE',
    why: "contact_submissions.reference's default and the invoker trigger contact_submission_defaults() (the public contact form)",
  },
  edge_security_events_id_seq: {
    needs: '',
    why: 'identity of edge_security_events.id: an insert needs no sequence privilege',
  },
  help_categories_id_seq: {
    needs: '',
    why: 'identity of help_categories.id: an insert needs no sequence privilege',
  },
  industries_id_seq: {
    needs: '',
    why: 'identity of industries.id: an insert needs no sequence privilege',
  },
  job_application_ref_seq: {
    needs: '',
    why: 'default of job_applications, which app_api does not insert into',
  },
  journal_categories_id_seq: {
    needs: '',
    why: 'identity of journal_categories.id: an insert needs no sequence privilege',
  },
  legal_hold_ref_seq: {
    needs: '',
    why: 'default of legal_holds, which app_api does not insert into',
  },
  login_attempts_id_seq: {
    needs: '',
    why: 'identity of login_attempts.id: an insert needs no sequence privilege',
  },
  options_id_seq: {
    needs: '',
    why: 'identity of options.id: an insert needs no sequence privilege',
  },
  privacy_request_ref_seq: {
    needs: 'USAGE',
    why: "privacy_requests.public_ref's default (member-consent-store's request insert)",
  },
  products_id_seq: {
    needs: '',
    why: 'identity of products.id: an insert needs no sequence privilege',
  },
  prompts_id_seq: {
    needs: '',
    why: 'identity of prompts.id: an insert needs no sequence privilege',
  },
  reaction_history_id_seq: {
    needs: '',
    why: 'identity of reaction_history.id: an insert needs no sequence privilege',
  },
  refund_ref_seq: { needs: '', why: 'default of refunds, which app_api does not insert into' },
  report_public_ref_seq: {
    needs: 'USAGE',
    why: "reports.public_ref's default (report-store's report insert)",
  },
  role_history_id_seq: {
    needs: '',
    why: 'identity of role_history.id: an insert needs no sequence privilege',
  },
  safety_escalation_ref_seq: {
    needs: '',
    why: 'drawn only by the SECURITY DEFINER raise_escalation() (0161), which runs as the owner',
  },
  security_incident_ref_seq: {
    needs: '',
    why: 'default of security_incidents, which app_api does not insert into',
  },
  subscription_events_id_seq: {
    needs: '',
    why: 'identity of subscription_events.id: an insert needs no sequence privilege',
  },
  support_ticket_ref_seq: {
    needs: '',
    why: 'drawn only by the SECURITY DEFINER open_support_ticket() (0143), which runs as the owner',
  },
  trust_signals_id_seq: {
    needs: '',
    why: 'identity of trust_signals.id: an insert needs no sequence privilege',
  },
  vendor_health_checks_id_seq: {
    needs: '',
    why: 'identity of vendor_health_checks.id: an insert needs no sequence privilege',
  },
  vibe_tags_id_seq: {
    needs: '',
    why: 'identity of vibe_tags.id: an insert needs no sequence privilege',
  },
};

/**
 * P-1091 (TRX-867): every function in `public` the member API's login (app_api) can EXECUTE, by its
 * signature, with how it runs: `definer` (SECURITY DEFINER, so the caller's rights do not limit it)
 * or `invoker` (the caller's rights and row policies apply). Since P-1092 (TRX-868, migration
 * 0326) PUBLIC executes none of our functions, so each is reached by a grant of its own. Exact: a
 * new function app_api can call, one it no longer can, or a changed kind fails here.
 */
type FunctionAccess = 'definer' | 'invoker';
const API_FUNCTIONS: Record<string, FunctionAccess> = {
  'accept_dm_request(p_request uuid, p_user uuid, p_slot_limit integer)': 'definer',
  'accept_group_invite(p_member uuid, p_invite uuid)': 'definer',
  'acquire_conversation_slot(p_conversation uuid, p_user uuid, p_limit integer)': 'definer',
  'add_trusted_contact(p_actor uuid, p_name text, p_phone e164, p_channel otp_channel_t, p_relationship text)':
    'definer',
  'admin_audit_row_hash(p_prev bytea, r jsonb)': 'invoker',
  'admin_consume_recovery_code(p_admin uuid, p_hash bytea, p_ip inet)': 'invoker',
  'admin_issue_recovery_codes(p_admin uuid, p_hashes bytea[])': 'invoker',
  'age_years(p_birth date, p_on date)': 'invoker',
  'answer_checkin(p_actor uuid, p_meetup uuid, p_response text)': 'definer',
  'app_current_user_id()': 'invoker',
  'app_env()': 'invoker',
  'append_profile_media(p_member uuid, p_media uuid)': 'definer',
  'block_member(p_actor uuid, p_target uuid, p_surface text, p_undo_seconds integer)': 'definer',
  'cancel_account_deletion(p_member uuid)': 'definer',
  'cancel_meetup(p_actor uuid, p_meetup uuid, p_note text)': 'definer',
  'cancel_meetups_for_pair(p_actor uuid, p_other uuid)': 'definer',
  'cancel_trial(p_member uuid)': 'definer',
  'cast_help_vote(p_article uuid, p_helpful boolean, p_opened_chat boolean, p_visit_hash bytea)':
    'definer',
  'chat_media_variants(p_member uuid, p_media uuid[])': 'definer',
  'claim_badge_payment(p_member uuid, p_application uuid, p_environments text[])': 'definer',
  'claim_redirect_batch(p_hash sha256_hash)': 'definer',
  'close_conversation(p_conversation uuid, p_reason text, p_actor uuid)': 'definer',
  'complete_onboarding(p_user uuid)': 'definer',
  'compute_member_role(p_user uuid, p_at timestamp with time zone)': 'invoker',
  'config_int(p_key text, p_default integer)': 'invoker',
  'content_live_export(p_locale text)': 'definer',
  'content_preview(p_entity_type text, p_id uuid, p_locale text)': 'definer',
  'content_run_schedule()': 'invoker',
  'content_workflow_tables()': 'invoker',
  'create_group(p_member uuid, p_name text, p_description text, p_topic text, p_icon_key text, p_join_rule group_join_rule_t, p_post_rule group_post_rule_t, p_rules text[])':
    'definer',
  'create_meetup(p_actor uuid, p_kind meetup_kind_t, p_title text, p_cost_note text, p_venue uuid, p_starts_at timestamp with time zone, p_ends_at timestamp with time zone, p_conversation uuid, p_group uuid, p_capacity integer, p_join_rule meetup_join_rule_t, p_share_with_trusted boolean, p_slot_limit integer)':
    'definer',
  'daily_spec_cap(p_role member_role_t)': 'invoker',
  'dealbreaker_match_count(p_viewer uuid, p_candidates uuid[])': 'definer',
  'decide_intro(p_session uuid, p_user uuid, p_decision intro_decision_t)': 'definer',
  'decide_join_request(p_manager uuid, p_group uuid, p_user uuid, p_approve boolean)': 'definer',
  'deck_recheck(p_viewer uuid, p_tab text, p_ids uuid[], p_dealbreakers boolean)': 'definer',
  'decline_dm_request(p_request uuid, p_user uuid)': 'definer',
  'decline_group_invite(p_member uuid, p_invite uuid)': 'definer',
  'delete_group(p_owner uuid, p_group uuid)': 'definer',
  'delete_group_message(p_member uuid, p_group uuid, p_message uuid)': 'definer',
  'delete_message(p_message uuid, p_user uuid)': 'definer',
  'discovery_candidates(p_viewer uuid, p_tab text, p_limit integer, p_dealbreakers boolean)':
    'definer',
  'email_unsubscribe_target(p_token_hash sha256_hash)': 'definer',
  'flutterwave_subscription_actionable(p_subscription uuid)': 'definer',
  'freeze_report_group_messages(p_report uuid, p_actor uuid)': 'definer',
  'freeze_report_messages(p_report uuid, p_actor uuid)': 'definer',
  'grant_entitlement(p_user uuid, p_source grant_source_t, p_source_id uuid, p_plan plan_t, p_starts_at timestamp with time zone, p_ends_at timestamp with time zone, p_reason text, p_actor actor_kind_t, p_admin uuid)':
    'definer',
  'group_member_status(p_group uuid)': 'definer',
  'group_message_audience(p_member uuid, p_group uuid, p_message uuid)': 'definer',
  'group_reaction_frames(p_actor uuid, p_group uuid, p_message uuid)': 'definer',
  'group_update_audience(p_actor uuid, p_group uuid)': 'definer',
  'has_current_consent(p_user uuid, p_kind consent_kind_t)': 'definer',
  'has_legal_hold(p_kind text, p_id uuid)': 'invoker',
  'hide_pending_upgrade(p_member uuid, p_media uuid)': 'definer',
  'incognito_entitled(p_role member_role_t)': 'invoker',
  'invoice_pdf_key(p_invoice uuid)': 'definer',
  'is_blocked_pair(p_a uuid, p_b uuid)': 'definer',
  'is_group_manager(p_group uuid)': 'definer',
  'join_group(p_member uuid, p_group uuid)': 'definer',
  'jsonb_has_secret_keys(p jsonb)': 'invoker',
  // P-1291 (0349, GAP-MOD16-69): the LH-nnn formatter, the default of legal_holds.public_ref.
  'legal_hold_ref(n bigint)': 'invoker',
  'leave_group(p_member uuid, p_group uuid)': 'definer',
  'list_group_members(p_member uuid, p_group uuid, p_status group_member_status_t, p_after_rank integer, p_after_at timestamp with time zone, p_after_id uuid, p_limit integer)':
    'definer',
  'list_group_messages(p_member uuid, p_group uuid, p_before_at timestamp with time zone, p_before_id uuid, p_limit integer)':
    'definer',
  'list_group_pinned(p_member uuid, p_group uuid)': 'definer',
  'list_groups(p_member uuid, p_mode text, p_topic text, p_q text, p_after_key text, p_after_id uuid, p_limit integer)':
    'definer',
  'list_invite_candidates(p_member uuid, p_q text, p_after_nickname text, p_after_id uuid, p_limit integer)':
    'definer',
  'list_my_blocks(p_actor uuid, p_before_created timestamp with time zone, p_before_id uuid, p_limit integer)':
    'definer',
  'list_my_group_invites(p_member uuid, p_after_created timestamp with time zone, p_after_id uuid, p_limit integer)':
    'definer',
  'mark_group_read(p_member uuid, p_group uuid, p_message uuid)': 'definer',
  'mark_likes_seen(p_reaction_ids uuid[])': 'definer',
  'mark_match_seen(p_match uuid)': 'definer',
  'mark_notification_opened(p_notification uuid)': 'definer',
  'mark_read(p_conversation uuid, p_user uuid, p_message uuid)': 'definer',
  'mark_support_read(p_ticket uuid)': 'definer',
  'meetup_pair_cancelled_now(p_a uuid, p_b uuid)': 'definer',
  'meetup_share_view(p_token_hash sha256_hash)': 'definer',
  'meetup_share_viewed(p_token_hash sha256_hash)': 'definer',
  'meetup_update_audience(p_meetup uuid)': 'definer',
  'meetup_visible(p_meetup uuid)': 'definer',
  'member_email(p_user uuid)': 'definer',
  'member_id_by_email(p_email citext)': 'definer',
  'member_listed(p_user uuid)': 'invoker',
  'member_profile_shown(p_owner uuid)': 'invoker',
  'migration_applied(p_name text)': 'definer',
  'monthly_partition_retention(p_parent text)': 'invoker',
  'nickname_is_held(p_nickname text)': 'definer',
  'offer_end_expired()': 'invoker',
  'offer_issue_code(p_claim uuid)': 'invoker',
  'open_intro(p_session uuid, p_user uuid, p_other_present boolean)': 'definer',
  'open_investor_grant(p_hash sha256_hash)': 'definer',
  'open_member_privacy_request(p_member uuid, p_kind privacy_request_t, p_field text)': 'definer',
  'open_support_ticket(p_client uuid, p_body text, p_topic text, p_help_article uuid, p_quick_topic text)':
    'definer',
  'post_group_system_message(p_actor uuid, p_group uuid, p_meetup uuid, p_pinned boolean)':
    'definer',
  'post_support_message(p_client uuid, p_ticket uuid, p_body text, p_quick_topic text)': 'definer',
  'propose_meetup_time(p_actor uuid, p_meetup uuid, p_starts_at timestamp with time zone)':
    'definer',
  'raise_escalation(p_user uuid, p_kind escalation_kind_t, p_report uuid, p_meetup uuid, p_checkin uuid, p_client uuid)':
    'definer',
  'raise_sms_cap_alert(p_policy text, p_subject text, p_window_start timestamp with time zone)':
    'definer',
  'read_watermark(p_conversation uuid)': 'definer',
  'record_export_download(p_user uuid, p_export uuid)': 'definer',
  // P-1362 (migration 0364): the kept FaceId of a passed face check, or its failure stamp.
  'claim_liveness_face(p_member uuid, p_session uuid)': 'definer',
  'record_liveness_face(p_member uuid, p_session uuid, p_ref bytea)': 'definer',
  'record_liveness_face_failed(p_member uuid, p_session uuid)': 'definer',
  'record_liveness_face_orphan(p_member uuid, p_session uuid, p_face_id text)': 'definer',
  // P-1378 (migration 0370): the hide end of a lapse, read by BL6 (P-1380).
  'lapse_hide_end(p_from timestamp with time zone)': 'definer',
  'record_liveness_result(p_member uuid, p_session uuid, p_status verification_result_t)':
    'definer',
  'record_meetup_feedback(p_actor uuid, p_meetup uuid, p_feeling text)': 'definer',
  'record_message_failure(p_sender uuid, p_conversation uuid, p_client_msg_id uuid, p_reason send_failure_t, p_rule_ids uuid[], p_body_hash bytea)':
    'definer',
  'record_reaction(p_actor uuid, p_target uuid, p_kind reaction_t, p_client_id uuid, p_surface feed_surface_t)':
    'definer',
  'record_redirect_counts(p_rows jsonb)': 'definer',
  'record_sandbox_badge_purchase(p_user uuid, p_application uuid)': 'definer',
  'record_verification(p_member uuid, p_kind verification_kind_t, p_vendor text, p_vendor_ref text, p_attempt_no integer, p_result verification_result_t, p_score numeric, p_application uuid)':
    'definer',
  'redeem_beta_invite(p_code_hash bytea, p_user uuid)': 'definer',
  'refresh_member_role(p_user uuid, p_reason text, p_actor actor_kind_t, p_admin uuid)': 'definer',
  'remove_group_reaction(p_member uuid, p_group uuid, p_message uuid)': 'definer',
  'remove_member(p_manager uuid, p_group uuid, p_user uuid)': 'definer',
  'remove_profile_media(p_member uuid, p_media uuid)': 'definer',
  'remove_trusted_contact(p_actor uuid, p_contact uuid)': 'definer',
  'reorder_profile_media(p_member uuid, p_kind media_kind_t, p_ids uuid[], p_main uuid)': 'definer',
  'report_message_sender(p_message uuid, p_actor uuid)': 'definer',
  'request_account_deletion(p_member uuid, p_reasons text[], p_note text, p_story boolean, p_reauth_method text, p_store_warned boolean, p_source text)':
    'definer',
  'request_liveness_manual_review(p_member uuid, p_session uuid)': 'definer',
  'respond_meetup(p_actor uuid, p_meetup uuid, p_status rsvp_status_t, p_added_to_calendar boolean)':
    'definer',
  'revoke_entitlement(p_grant uuid, p_reason text, p_actor actor_kind_t, p_admin uuid)': 'definer',
  'role_after_lapse(p_user uuid, p_subscription uuid, p_at timestamp with time zone)': 'invoker',
  'security_incident_ref(n bigint)': 'invoker',
  'send_direct_spec(p_sender uuid, p_target uuid, p_note text, p_prompt_answer uuid, p_spam_score real, p_filtered boolean, p_week_limit integer, p_abroad_limit integer, p_expiry_days integer)':
    'definer',
  'send_feedback(p_client uuid, p_rating smallint, p_text text, p_screen text, p_platform platform_t, p_app_version text)':
    'definer',
  'send_group_invites(p_member uuid, p_group uuid, p_ids uuid[])': 'definer',
  'send_group_message(p_member uuid, p_group uuid, p_client_msg_id uuid, p_body text, p_reply_to uuid, p_safety_flags text[])':
    'definer',
  'send_intro_message(p_session uuid, p_sender uuid, p_kind prompt_answer_kind_t, p_body text, p_media_id uuid, p_duration_ms integer, p_safety_verdict safety_verdict_t)':
    'definer',
  'send_message(p_conversation uuid, p_sender uuid, p_client_msg_id uuid, p_kind message_kind_t, p_body text, p_reply_to uuid, p_effect_key text, p_media uuid[], p_safety_verdict safety_verdict_t, p_safety_flags text[], p_slot_limit integer)':
    'definer',
  'set_checkin_coarse_location(p_actor uuid, p_meetup uuid, p_latitude double precision, p_longitude double precision)':
    'definer',
  'set_group_member_role(p_owner uuid, p_group uuid, p_user uuid, p_role group_role_t)': 'definer',
  'set_group_message_pinned(p_actor uuid, p_group uuid, p_message uuid, p_pinned boolean)':
    'definer',
  'set_group_reaction(p_member uuid, p_group uuid, p_message uuid, p_emoji text)': 'definer',
  'set_profile_pause(p_member uuid, p_paused boolean)': 'definer',
  'set_profile_privacy(p_member uuid, p_show_distance boolean, p_incognito boolean)': 'definer',
  'set_profile_strength(p_user uuid, p_score smallint)': 'definer',
  'shared_spec_keys(p_viewer uuid, p_target uuid, p_match uuid)': 'definer',
  'site_path(p_locale text, p_prefix text, p_slug text)': 'invoker',
  'skip_intro(p_session uuid, p_user uuid, p_limit integer)': 'definer',
  'snooze_checkin(p_actor uuid, p_meetup uuid)': 'definer',
  'spend_spec_view(p_user uuid, p_local_day date)': 'definer',
  'start_trial(p_member uuid, p_key bytea)': 'definer',
  'story_partner_token(p_hash sha256_hash, p_action text)': 'definer',
  'submit_age_check(p_member uuid, p_media uuid, p_bell_title text)': 'definer',
  'submit_job_application(p_id uuid, p_job_id uuid, p_input jsonb, p_cv_upload_id uuid)': 'definer',
  'submit_story(p_id uuid, p_partner1_id uuid, p_partner2_id uuid, p_input jsonb, p_partner1_email_enc bytea, p_partner2_email_enc bytea, p_partner1_email_hash sha256_hash, p_partner2_email_hash sha256_hash, p_partner1_token_hash sha256_hash, p_partner2_token_hash sha256_hash, p_ip_prefix cidr, p_payload_enc bytea)':
    'definer',
  'support_ticket_messages(p_ticket uuid, p_before timestamp with time zone, p_before_id uuid, p_limit integer)':
    'definer',
  'suppress_marketing_email(p_user uuid)': 'definer',
  'touch_member_activity()': 'definer',
  'transfer_group(p_owner uuid, p_group uuid, p_user uuid)': 'definer',
  'trial_eligibility(p_member uuid, p_key bytea)': 'definer',
  'trial_identity_fingerprint(p_member uuid, p_event uuid)': 'definer',
  'unblock_member(p_actor uuid, p_block uuid, p_rematch_hours integer)': 'definer',
  'undo_reaction(p_actor uuid, p_target uuid, p_via text)': 'definer',
  'unhide_conversation(p_conversation uuid, p_actor uuid)': 'definer',
  'unmatch(p_match uuid, p_user uuid)': 'definer',
  'update_group(p_owner uuid, p_group uuid, p_expected text, p_changes jsonb)': 'definer',
  'uuid_v7(p_ts timestamp with time zone)': 'invoker',
  'waitlist_confirm(p_token_hash sha256_hash)': 'definer',
  'waitlist_count_outside(p_country iso_country)': 'definer',
  'waitlist_join(p_id uuid, p_channel text, p_identifier_hash sha256_hash, p_identifier_enc bytea, p_city_id integer, p_city_text text, p_country text, p_locale app_locale, p_marketing_opt_in boolean, p_confirm_token_hash sha256_hash, p_campaign_code text, p_ref_code text, p_src text, p_source_page text, p_consent_text_hash sha256_hash, p_consent_text_version text)':
    'definer',
  'waitlist_unsubscribe(p_token_hash sha256_hash)': 'definer',
  'withdraw_verification(p_user uuid)': 'definer',
};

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
  test('each allow-listed object holds exactly the table and column privileges it needs (P-0962)', async () => {
    const tables = await migrator<{ name: string; privs: string[] }[]>`
      SELECT c.relname AS name,
             coalesce((SELECT array_agg(DISTINCT a.privilege_type::text ORDER BY a.privilege_type::text)
                         FROM aclexplode(c.relacl) a WHERE a.grantee = 'app_api'::regrole), '{}') AS privs
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY(${Object.keys(ALLOW)}) AND NOT c.relispartition`;
    const columns = await migrator<{ name: string; priv: string; cols: string[] }[]>`
      SELECT c.relname AS name, a.privilege_type AS priv,
             array_agg(att.attname::text ORDER BY att.attname) AS cols
        FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(att.attacl) a
       WHERE n.nspname = 'public' AND c.relname = ANY(${Object.keys(ALLOW)}) AND NOT c.relispartition
         AND att.attnum > 0 AND NOT att.attisdropped AND a.grantee = 'app_api'::regrole
       GROUP BY c.relname, a.privilege_type`;
    const held = Object.fromEntries(
      tables.map((row) => [
        row.name,
        {
          table: [...row.privs],
          columns: Object.fromEntries(
            columns
              .filter((column) => column.name === row.name)
              .map((column) => [column.priv, [...column.cols]]),
          ),
        },
      ]),
    );
    const wanted = Object.fromEntries(
      Object.entries(ALLOW).map(([name, entry]) => [
        name,
        {
          table: tablePrivileges(entry.needs),
          columns: Object.fromEntries(
            Object.entries(entry.columns ?? {}).map(([priv, cols]) => [priv, [...cols!].sort()]),
          ),
        },
      ]),
    );
    expect(held).toEqual(wanted);
  });

  test("each partition of an allow-listed table holds its parent's table privileges, no column more", async () => {
    const rows = await migrator<{ part: string; parent: string; same: boolean; extra: string[] }[]>`
      SELECT c.relname AS part, p.relname AS parent,
             coalesce((SELECT array_agg(a.privilege_type::text ORDER BY 1) FROM aclexplode(c.relacl) a
                        WHERE a.grantee = 'app_api'::regrole), '{}')
               = coalesce((SELECT array_agg(a.privilege_type::text ORDER BY 1) FROM aclexplode(p.relacl) a
                            WHERE a.grantee = 'app_api'::regrole), '{}') AS same,
             coalesce((SELECT array_agg(att.attname::text || ':' || a.privilege_type ORDER BY 1)
                         FROM pg_attribute att, aclexplode(att.attacl) a
                        WHERE att.attrelid = c.oid AND a.grantee = 'app_api'::regrole
                          AND NOT has_column_privilege('app_api', p.oid, att.attname, a.privilege_type)),
                      '{}') AS extra
        FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
        JOIN pg_namespace n ON n.oid = p.relnamespace
       WHERE n.nspname = 'public' AND p.relname = ANY(${Object.keys(ALLOW)}) AND c.relispartition`;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => !row.same || row.extra.length > 0).map((row) => row.part)).toEqual(
      [],
    );
  });

  test('migration 0276: beta_invites is closed; redeem_beta_invite() is SECURITY DEFINER for app_api only', async () => {
    const [closed] = await migrator<{ open: string[] }[]>`
      SELECT coalesce(array_agg(c.relname::text ORDER BY c.relname), '{}') AS open
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY(${CLOSED_0276})
         AND (has_table_privilege('app_api', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
              OR has_any_column_privilege('app_api', c.oid, 'SELECT, INSERT, UPDATE'))`;
    expect(closed!.open).toEqual([]);
    const [fn] = await migrator<
      { definer: boolean; path: string[] | null; publicRun: boolean; api: boolean }[]
    >`
      SELECT p.prosecdef AS definer, p.proconfig AS path,
             EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS "publicRun",
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api
        FROM pg_proc p WHERE p.oid = 'redeem_beta_invite(bytea, uuid)'::regprocedure`;
    expect(fn).toEqual({
      definer: true,
      path: ['search_path=public, pg_temp'],
      publicRun: false,
      api: true,
    });
  });
  test('every sequence in public is listed; app_api holds exactly what it uses on each (P-0976)', async () => {
    const rows = await migrator<{ name: string; privs: string[] }[]>`
      SELECT s.relname AS name,
             coalesce((SELECT array_agg(DISTINCT a.privilege_type::text ORDER BY a.privilege_type::text)
                         FROM aclexplode(s.relacl) a WHERE a.grantee = 'app_api'::regrole), '{}') AS privs
        FROM pg_class s JOIN pg_namespace n ON n.oid = s.relnamespace
       WHERE n.nspname = 'public' AND s.relkind = 'S'
       ORDER BY 1`;
    const problems: string[] = [];
    for (const { name, privs } of rows) {
      const entry = SEQUENCES[name];
      const held = privs.join(', ');
      if (!entry) {
        problems.push(
          `${name}: a sequence the list does not name (app_api holds ${held || 'nothing'}). List it in SEQUENCES with the reason app_api uses it, or with nothing and revoke it from app_api in a migration and in roles.sql`,
        );
      } else if (held !== entry.needs) {
        problems.push(
          `${name}: app_api holds ${held || 'nothing'}, the list says ${entry.needs || 'nothing'}. Revoke the rest in a migration and in roles.sql, or correct the entry with its reason`,
        );
      }
    }
    for (const name of Object.keys(SEQUENCES)) {
      if (!rows.some((row) => row.name === name)) {
        problems.push(`${name}: listed but no longer exists. Remove the entry`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe.skipIf(!ready)('app_api executes only the functions it is meant to (P-1091)', () => {
  const migrator = postgres(url ?? '', { max: 1 });
  afterAll(() => migrator.end());
  /** Functions in `public` that are not an extension's (PostGIS and the like are not ours). */
  const ours = (alias: string) =>
    migrator.unsafe(`n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.objid = ${alias}.oid AND d.deptype = 'e')`);

  test('the functions app_api can execute are exactly the listed ones, each run as listed', async () => {
    const rows = await migrator<{ sig: string; definer: boolean }[]>`
      SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig,
             p.prosecdef AS definer
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE ${ours('p')} AND has_function_privilege('app_api', p.oid, 'EXECUTE')
       ORDER BY 1`;
    const held: Record<string, FunctionAccess> = Object.fromEntries(
      rows.map((row) => [row.sig, row.definer ? 'definer' : 'invoker']),
    );
    // Positive control: the member API calls well over a hundred functions, block_member among them.
    expect(rows.length).toBeGreaterThan(100);
    expect(Object.keys(held).some((sig) => sig.startsWith('block_member('))).toBe(true);
    const unlisted = Object.keys(held).filter((sig) => !(sig in API_FUNCTIONS));
    const stale = Object.keys(API_FUNCTIONS).filter((sig) => !(sig in held));
    const changed = Object.keys(held).filter(
      (sig) => sig in API_FUNCTIONS && API_FUNCTIONS[sig] !== held[sig],
    );
    expect(
      { unlisted, stale, changed },
      'A function the member API can execute is not listed, is listed but no longer callable, or ' +
        'runs differently: add it to API_FUNCTIONS with its kind (if the member API is meant to ' +
        'call it), or REVOKE EXECUTE from app_api in a migration and in roles.sql; remove stale ' +
        'entries; a changed kind needs review (SECURITY DEFINER bypasses row policies).',
    ).toEqual({ unlisted: [], stale: [], changed: [] });
  });

  test('every SECURITY DEFINER function pins its search_path, and no function of ours is executable by PUBLIC (P-1092)', async () => {
    const rows = await migrator<
      { sig: string; definer: boolean; pinned: boolean; open: boolean }[]
    >`
      SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig,
             p.prosecdef AS definer,
             EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
                      WHERE c LIKE 'search_path=%') AS pinned,
             has_function_privilege('public', p.oid, 'EXECUTE') AS open
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE ${ours('p')}
       ORDER BY 1`;
    // Positive control: well over a hundred definer functions and over two hundred in all are read.
    expect(rows.filter((row) => row.definer).length).toBeGreaterThan(100);
    expect(rows.length).toBeGreaterThan(200);
    expect(
      {
        noSearchPath: rows.filter((row) => row.definer && !row.pinned).map((row) => row.sig),
        publicExecute: rows.filter((row) => row.open).map((row) => row.sig),
      },
      'A SECURITY DEFINER function must SET search_path (e.g. `SET search_path = public, pg_temp`), ' +
        'and no function of ours may be executable by PUBLIC: REVOKE EXECUTE ON FUNCTION … FROM ' +
        'PUBLIC in the migration, then grant the roles that call it (in a guarded block, and in ' +
        'roles.sql). A trigger function needs no grant.',
    ).toEqual({ noSearchPath: [], publicExecute: [] });
  });

  test('the app logins can still execute the extension functions our code calls (P-1092)', async () => {
    // PostGIS and pgcrypto keep their own grants (0326 skips extension-owned functions). If an
    // extension install or upgrade ever left these closed, the app would fail at run time.
    const names = [
      'st_makepoint',
      'st_setsrid',
      'st_x',
      'st_y',
      'st_dwithin',
      'st_distance',
      'digest',
    ];
    const rows = await migrator<{ who: string; name: string; overloads: number; closed: number }[]>`
      SELECT r.who, p.proname AS name, count(*)::int AS overloads,
             count(*) FILTER (WHERE NOT has_function_privilege(r.who, p.oid, 'EXECUTE'))::int AS closed
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace,
             unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS r(who)
       WHERE n.nspname = 'public' AND p.proname = ANY(${names})
       GROUP BY r.who, p.proname ORDER BY 1, 2`;
    // Positive control: every name is found for every login.
    expect(rows.length).toBe(names.length * 3);
    expect(rows.filter((row) => row.closed > 0)).toEqual([]);
  });
});
