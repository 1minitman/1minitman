import { z } from '@hono/zod-openapi';
import { CursorSchema } from './primitives';

/*
 * Member 360 on the admin surface (MOD-05-API-03a; plan §3.2 A10, §4.1, §4.3 rules 2, 3, 5, 6
 * and 7, [ADM A10]). `GET /members/{id}` is the header and the overview; `GET /members/{id}/{tab}`
 * is one tab. Each tab reads only the tables §3.2 lists for it (rule 6), so every schema here is
 * strict: a field the tab does not declare fails the contract test. Personal fields arrive masked
 * (rule 3); the reveal endpoint is the only way to see them. Never returned (rule 5): values of
 * the sensitive option sets, `profiles.location`, liveness video references, face template
 * content, password hashes and whole push tokens.
 */

const At = z.iso.datetime();
const AtOrNull = At.nullable();

/**
 * A processed rendition signed for the console (GAP-MOD05-14, P-0674, TRX-454): P-0407's signed
 * GET, audience `admin`, living at most 5 minutes [ADM A01]; both null while nothing is processed.
 */
const SignedUrl = {
  url: z.url().nullable(),
  url_expires_at: AtOrNull,
};
/** A masked personal value (rule 3): `a***@g***.com`, `102.89.*.*`, `Chrome on Android`. */
const Masked = z.string().nullable();
/** `admin_audit_log.id` and `login_attempts.id`: 64-bit numbers sent as text. */
const BigintText = z.string().regex(/^\d{1,19}$/);

/** The tabs of MOD-05-API-03a. */
export const MEMBER_360_TABS_03A = [
  'profile',
  'media',
  'prompts',
  'verification',
  'devices',
  'consents',
  'audit',
] as const;
/** The tabs of MOD-05-API-03b (P-0405, TRX-218). */
export const MEMBER_360_TABS_03B = [
  'billing',
  'safety',
  'connections',
  'notifications',
  'support',
  'data-requests',
  'timeline',
] as const;
/** Every Member 360 tab (§3.2 A10, besides the header and the overview). */
export const MEMBER_360_TABS = [...MEMBER_360_TABS_03A, ...MEMBER_360_TABS_03B] as const;
export type Member360Tab = (typeof MEMBER_360_TABS)[number];

/** The sections of each tab, in the order the console shows them. */
export const MEMBER_360_SECTIONS = {
  profile: [
    'profile',
    'nickname_history',
    'languages',
    'vibes',
    'answers',
    'partner_preferences',
    'preference_sections',
    'preference_options',
    'international_countries',
    'settings',
  ],
  media: ['slots', 'history'],
  prompts: ['answers', 'removed'],
  verification: [
    'applications',
    'records',
    'liveness_sessions',
    'face_template',
    'carrier_checks',
    'phones',
    'briefing_acks',
    'upgrade_progress',
    'pending_actions',
  ],
  devices: [
    'devices',
    'sessions',
    'login_attempts',
    'new_device_challenges',
    'lockouts',
    'password_resets',
    'oauth_identities',
    'password',
    'push_tokens',
  ],
  consents: ['current', 'history'],
  audit: ['entries'],
  billing: [
    'subscriptions',
    'subscription_events',
    'transactions',
    'invoices',
    'refunds',
    'disputes',
    'grants',
    'trials',
    'credits',
    'lapse_choices',
    'customers',
    'role_history',
    'usage_counters',
  ],
  safety: [
    'reports_filed',
    'reports_received',
    'block_counts',
    'blocks',
    'hidden_counts',
    'cases',
    'actions',
    'restrictions',
    'appeals',
    'rule_hits',
    'trust_signals',
    'identity_links',
    'trusted_contacts',
    'checkins',
    'escalations',
  ],
  connections: [
    'matches',
    'intro_sessions',
    'conversations',
    'participations',
    'dm_requests',
    'groups',
    'group_memberships',
    'meetups',
    'rsvps',
    'calls',
    'reaction_counts',
    'spotlight_turns',
  ],
  notifications: ['preferences', 'push_tokens', 'settings', 'log', 'inbox', 'email_suppressions'],
  support: ['tickets', 'feedback', 'help_votes'],
  'data-requests': ['exports', 'deletions', 'privacy_requests', 'legal_holds'],
  timeline: ['items'],
} as const satisfies Record<Member360Tab, readonly [string, ...string[]]>;
export type Member360Section<T extends Member360Tab = Member360Tab> =
  (typeof MEMBER_360_SECTIONS)[T][number];

/** How many rows each section returns per page (the newest first, where a section is paged). */
export const MEMBER_360_PAGE_SIZE = 25;

/**
 * `?section=&cursor=`: without them the tab returns every section's first page; with `section`,
 * only that section; with `cursor` too, that section's next page (keyset, never OFFSET).
 */
export const member360TabQuerySchema = <T extends Member360Tab>(tab: T) =>
  z
    .object({
      section: z.enum(MEMBER_360_SECTIONS[tab]).optional(),
      cursor: CursorSchema.optional(),
    })
    .refine((query) => query.cursor === undefined || query.section !== undefined, {
      message: 'A cursor needs the section it pages',
      path: ['cursor'],
    });

/** One section: a page of rows and the cursor of the next page, null on the last. */
const section = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), next_cursor: CursorSchema.nullable() }).strict();

/** The sections of a tab; a `?section=` request carries only the one it names. */
const sections = <S extends Record<string, z.ZodType>>(shape: S) =>
  z
    .object(
      Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, section(v)])) as {
        [K in keyof S]: ReturnType<typeof section<S[K]>>;
      },
    )
    .partial()
    .strict();

const tabSchema = <T extends Member360Tab, S extends Record<string, z.ZodType>>(tab: T, shape: S) =>
  z.object({ tab: z.literal(tab), sections: sections(shape) }).strict();

// ---- The header and the overview: GET /members/{id} -----------------------------------------

export const MEMBER_360_BANNERS = [
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
  'role_drift',
] as const;

/** The A10 header (tables `users`, `profiles`, `profile_media`, `account_restrictions`, `v_role_drift`). */
export const Member360HeaderSchema = z
  .object({
    id: z.uuid(),
    /** Null while the member has no profile yet (onboarding). */
    nickname: z.string().nullable(),
    /** Instead of `profiles.birth_date` (rule 3); the date itself is a reveal. */
    age: z.number().int().nullable(),
    city_name: z.string().nullable(),
    /** `users.country`. */
    country: z.string().nullable(),
    role: z.string(),
    plan: z.string(),
    status: z.string(),
    is_verified: z.boolean(),
    verified_at: AtOrNull,
    member_since: At,
    last_active_at: AtOrNull,
    /** A main photo is set (`profile_media.is_main`). */
    has_photo: z.boolean(),
    /**
     * The main photo's processed rendition (GAP-MOD05-14, P-0674): a signed GET of the variants
     * bucket for at most 5 minutes [ADM A01], never the stored object or the quarantine bucket;
     * nulls while nothing is processed.
     */
    photo: z.object(SignedUrl).strict(),
    banners: z.array(
      z
        .object({
          kind: z.enum(MEMBER_360_BANNERS),
          /** A restriction's `ends_at` or the scheduled deletion; null for permanent or drift. */
          until: AtOrNull,
        })
        .strict(),
    ),
    /** `v_role_drift`: the cached role or plan differs from the computed one. */
    role_drift: z
      .object({
        cached_role: z.string(),
        computed_role: z.string().nullable(),
        cached_plan: z.string(),
        computed_plan: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .openapi('Member360Header');

const RestrictionSchema = z
  .object({
    id: z.uuid(),
    kind: z.string(),
    scope: z.array(z.string()),
    source: z.string(),
    reason_code: z.string(),
    member_message_key: z.string().nullable(),
    starts_at: At,
    ends_at: AtOrNull,
    created_at: At,
  })
  .strict();

/**
 * PLACEHOLDER (GAP-MOD05-12): no source defines the timeline's item kinds or their wording. The
 * API returns typed items with this provisional kind list and the console words them.
 */
export const MEMBER_360_TIMELINE_KINDS = [
  'signed_up',
  'restriction_created',
  'restriction_lifted',
  'appeal_submitted',
  'report_filed',
  'report_received',
  'media_uploaded',
  'subscription_started',
  'subscription_ended',
  'consent_changed',
  'admin_action',
] as const;

/** The tables a timeline item can point at: each one a table of another tab (§3.2 "the tables above"). */
export const MEMBER_360_TIMELINE_TABLES = [
  'users',
  'account_restrictions',
  'appeals',
  'reports',
  'media_assets',
  'subscriptions',
  'consent_records',
  'admin_audit_log',
] as const;

/**
 * One timeline item: when, what kind, and the row it comes from. No wording and nothing of the
 * row beyond its id; the tab the row belongs to shows the rest, to whoever may open that tab.
 */
export const Member360TimelineItemSchema = z
  .object({
    at: At,
    kind: z.enum(MEMBER_360_TIMELINE_KINDS),
    ref: z
      .object({
        table: z.enum(MEMBER_360_TIMELINE_TABLES),
        /** A uuid, or for `admin_audit_log` its 64-bit id as text. */
        id: z.string().min(1),
      })
      .strict(),
  })
  .strict()
  .openapi('Member360TimelineItem');
export type Member360TimelineItem = z.infer<typeof Member360TimelineItemSchema>;

/**
 * The A10 overview (tables `users`, `profiles.profile_strength`, `v_member_entitlements`,
 * `account_restrictions`, `reports`, `moderation_cases`).
 */
export const Member360OverviewSchema = z
  .object({
    summary: z
      .object({
        email: Masked,
        first_name: Masked,
        last_name: Masked,
        locale: z.string(),
        signup_path: z.string(),
        onboarding_step: z.number().int(),
        onboarding_completed_at: AtOrNull,
        email_verified_at: AtOrNull,
      })
      .strict(),
    profile_strength: z.number().int().nullable(),
    entitlements: z
      .object({
        role: z.string(),
        plan: z.string(),
        is_verified: z.boolean(),
        is_restricted: z.boolean(),
        entitlements: z.record(z.string(), z.unknown()),
      })
      .strict()
      .nullable(),
    restrictions: z.array(RestrictionSchema),
    /** Reports against the member still `open`, `triaged` or `in_review`. */
    open_reports: z.number().int().nonnegative(),
    /** Cases about the member still `queued`, `claimed` or `awaiting_member`. */
    open_cases: z.number().int().nonnegative(),
    /**
     * The newest timeline items, at most `timeline_limit` (`admin.member360_overview_items`):
     * the first page of the timeline tab, cut to that length (MOD-05-API-03b, TRX-218).
     */
    timeline: z.array(Member360TimelineItemSchema).max(25),
    timeline_limit: z.number().int().min(1),
  })
  .strict();

export const Member360Schema = z
  .object({ header: Member360HeaderSchema, overview: Member360OverviewSchema })
  .strict()
  .openapi('Member360');
export type Member360 = z.infer<typeof Member360Schema>;

// ---- Profile ------------------------------------------------------------------------------

const OptionRef = z.object({ key: z.string(), label_key: z.string() }).strict();

export const Member360ProfileTabSchema = tabSchema('profile', {
  profile: z
    .object({
      nickname: z.string(),
      nickname_is_default: z.boolean(),
      nickname_changed_at: AtOrNull,
      /** The full date is a reveal (`birth_date`). */
      age: z.number().int().nullable(),
      gender: z.string(),
      interested_in: z.string(),
      intention: z.string(),
      bio: z.string().nullable(),
      height_cm: z.number().int().nullable(),
      relationship_history: z.string().nullable(),
      job_title: z.string().nullable(),
      employer: z.string().nullable(),
      show_employer: z.boolean(),
      industry_slug: z.string().nullable(),
      industry_label_key: z.string().nullable(),
      /** City and country only; `profiles.location` is never returned (rule 5). */
      city_id: z.number().int().nullable(),
      city_name: z.string().nullable(),
      country: z.string().nullable(),
      location_source: z.string().nullable(),
      location_updated_at: AtOrNull,
      timezone: z.string(),
      presence_pref: z.string(),
      status_note: z.string().nullable(),
      status_note_expires_at: AtOrNull,
      is_hidden: z.boolean(),
      hidden_reason: z.string().nullable(),
      spotlight_opt_out: z.boolean(),
      show_distance: z.boolean(),
      incognito: z.boolean(),
      // P-1441 (TRX-1216): the member's own pause (AS2, D17); null while not paused.
      paused_at: AtOrNull,
      profile_strength: z.number().int(),
      premium_sections_done: z.array(z.string()),
      updated_at: At,
    })
    .strict(),
  nickname_history: z
    .object({ id: z.uuid(), nickname: z.string(), used_from: At, used_to: At, held_until: At })
    .strict(),
  languages: z.object({ language_code: z.string(), position: z.number().int() }).strict(),
  vibes: z
    .object({
      vibe_tag_id: z.number().int(),
      source: z.string(),
      position: z.number().int(),
      created_at: At,
    })
    .strict(),
  /**
   * Answers grouped by option set. A sensitive set (`option_sets.pii_class = 'sensitive'`:
   * faith, faith practice, genotype) says only that it is answered and which consent it needs;
   * `options` is then null (rule 5).
   */
  answers: z
    .object({
      set_key: z.string(),
      label_key: z.string(),
      sensitive: z.boolean(),
      needs_consent: z.string().nullable(),
      answered: z.literal(true),
      answered_at: At,
      options: z.array(OptionRef).nullable(),
    })
    .strict(),
  partner_preferences: z
    .object({
      show_me: z.string(),
      age_min: z.number().int(),
      age_max: z.number().int(),
      max_distance_km: z.number().int(),
      intentions: z.array(z.string()),
      verified_only: z.boolean(),
      active_this_week: z.boolean(),
      include_international: z.boolean(),
      open_to_long_distance: z.boolean(),
      open_to_relocating: z.boolean(),
      open_when_travelling: z.boolean(),
      likes_sort: z.string(),
      likes_kinds: z.array(z.string()),
      updated_at: At,
    })
    .strict(),
  preference_sections: z
    .object({ set_key: z.string(), is_dealbreaker: z.boolean(), updated_at: At })
    .strict(),
  /** As `answers`: a sensitive set gives its count only, never the options chosen (rule 5). */
  preference_options: z
    .object({
      set_key: z.string(),
      sensitive: z.boolean(),
      count: z.number().int().nonnegative(),
      options: z.array(OptionRef).nullable(),
    })
    .strict(),
  international_countries: z
    .object({ country: z.string(), position: z.number().int(), added_at: At })
    .strict(),
  settings: z
    .object({
      theme: z.string(),
      data_saver: z.boolean(),
      haptics_enabled: z.boolean(),
      sounds_enabled: z.boolean(),
      reduce_motion: z.boolean().nullable(),
      show_active_status: z.boolean(),
      discreet_mode: z.boolean(),
      quiet_hours_enabled: z.boolean(),
      quiet_hours_start: z.string(),
      quiet_hours_end: z.string(),
      show_plan_ring: z.boolean(),
      send_read_receipts: z.boolean(),
      coach_tips_done_at: AtOrNull,
      updated_at: At,
    })
    .strict(),
}).openapi('Member360ProfileTab');

// ---- Media --------------------------------------------------------------------------------

const MediaReview = {
  media_id: z.uuid(),
  ...SignedUrl,
  kind: z.string(),
  status: z.string(),
  face_match: z.string(),
  face_match_score: z.number().nullable(),
  face_count: z.number().int().nullable(),
  moderation_status: z.string(),
  moderation_labels: z.record(z.string(), z.unknown()),
  colour_filter_detected: z.boolean(),
  ai_generated_score: z.number().nullable(),
  duration_ms: z.number().int().nullable(),
  uploaded_at: At,
};

/**
 * Never a storage key, and never the quarantine bucket: `url` is a processed rendition signed for
 * the console (GAP-MOD05-14, P-0674), null while nothing is processed.
 */
export const Member360MediaTabSchema = tabSchema('media', {
  slots: z
    .object({
      ...MediaReview,
      position: z.number().int(),
      is_main: z.boolean(),
      hidden_reason: z.string().nullable(),
      hidden_until: AtOrNull,
    })
    .strict(),
  /** Photos and clips no longer in a slot, kept until `purge_after`. */
  history: z
    .object({
      id: z.uuid(),
      ...MediaReview,
      deleted_at: AtOrNull,
      purge_after: AtOrNull,
    })
    .omit({ media_id: true })
    .strict(),
}).openapi('Member360MediaTab');

// ---- Prompts ------------------------------------------------------------------------------

const PromptAnswer = {
  id: z.uuid(),
  prompt_key: z.string(),
  prompt_text_key: z.string(),
  position: z.number().int(),
  kind: z.string(),
  text_answer: z.string().nullable(),
  /** The voice note's metadata, and its processed rendition signed for playback (P-0674). */
  voice: z
    .object({
      media_id: z.uuid(),
      ...SignedUrl,
      duration_ms: z.number().int().nullable(),
      status: z.string().nullable(),
      moderation_status: z.string().nullable(),
    })
    .strict()
    .nullable(),
  transcript: z.string().nullable(),
  moderation_status: z.string(),
  moderation_labels: z.record(z.string(), z.unknown()),
  created_at: At,
  updated_at: At,
};

export const Member360PromptsTabSchema = tabSchema('prompts', {
  answers: z.object(PromptAnswer).strict(),
  removed: z
    .object({
      ...PromptAnswer,
      removed_at: At,
      removed_by_kind: z.string().nullable(),
      removed_reason_code: z.string().nullable(),
      undo_until: AtOrNull,
    })
    .strict(),
}).openapi('Member360PromptsTab');

// ---- Verification -------------------------------------------------------------------------

export const Member360VerificationTabSchema = tabSchema('verification', {
  applications: z
    .object({
      id: z.uuid(),
      status: z.string(),
      steps_done: z.array(z.string()),
      current_step: z.string(),
      trigger_surface: z.string().nullable(),
      auto_decided: z.boolean(),
      risk_score: z.number().nullable(),
      fix_step: z.string().nullable(),
      decision_reason_code: z.string().nullable(),
      member_message_key: z.string().nullable(),
      decision_note: z.string().nullable(),
      is_fraud: z.boolean(),
      reviewer_admin_id: z.uuid().nullable(),
      payment_transaction_id: z.uuid().nullable(),
      refund_id: z.uuid().nullable(),
      started_at: At,
      submitted_at: AtOrNull,
      sla_due_at: AtOrNull,
      decided_at: AtOrNull,
      updated_at: At,
    })
    .strict(),
  records: z
    .object({
      id: z.uuid(),
      kind: z.string(),
      vendor: z.string(),
      attempt_no: z.number().int(),
      result: z.string(),
      score: z.number().nullable(),
      reason_codes: z.array(z.string()),
      badge_application_id: z.uuid().nullable(),
      created_at: At,
      expires_at: AtOrNull,
    })
    .strict(),
  /** Never the video or the vendor's session reference (rule 5). */
  liveness_sessions: z
    .object({
      id: z.uuid(),
      vendor: z.string(),
      attempt_no: z.number().int(),
      status: z.string(),
      sent_to_manual_review: z.boolean(),
      video_deleted_at: AtOrNull,
      created_at: At,
      completed_at: AtOrNull,
    })
    .strict(),
  /** Metadata only: never the template reference or the fingerprint (rule 5). */
  face_template: z
    .object({
      vendor: z.string(),
      consent_record_id: z.uuid().nullable(),
      created_at: At,
      rotated_at: AtOrNull,
      deleted_at: AtOrNull,
      retained_for_ban: z.boolean(),
    })
    .strict(),
  carrier_checks: z
    .object({
      id: z.uuid(),
      phone_number_id: z.uuid(),
      vendor: z.string(),
      trigger: z.string(),
      sim_swap_at: AtOrNull,
      line_age_days: z.number().int().nullable(),
      number_type: z.string().nullable(),
      is_roaming: z.boolean().nullable(),
      result: z.string(),
      hold_until: AtOrNull,
      next_check_due_at: At,
      created_at: At,
    })
    .strict(),
  phones: z
    .object({
      id: z.uuid(),
      /** Masked (rule 3); the number is a reveal (`phone`). */
      phone: Masked,
      country: z.string(),
      number_type: z.string(),
      carrier_name: z.string().nullable(),
      verified_at: AtOrNull,
      verified_channel: z.string().nullable(),
      sign_in_enabled: z.boolean(),
      sim_swap_detected_at: AtOrNull,
      released_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  briefing_acks: z
    .object({
      id: z.uuid(),
      briefing_version: z.string(),
      cards_viewed: z.array(z.number().int()),
      acknowledged_at: At,
      expires_at: At,
    })
    .strict(),
  upgrade_progress: z.object({ flow: z.string(), step: z.string(), completed_at: At }).strict(),
  pending_actions: z
    .object({
      id: z.uuid(),
      kind: z.string(),
      target_user_id: z.uuid().nullable(),
      target_ref: z.uuid().nullable(),
      gate: z.string(),
      created_at: At,
      completed_at: AtOrNull,
      expires_at: At,
    })
    .strict(),
}).openapi('Member360VerificationTab');

// ---- Devices and sessions -----------------------------------------------------------------

export const Member360DevicesTabSchema = tabSchema('devices', {
  devices: z
    .object({
      id: z.uuid(),
      platform: z.string(),
      model: z.string().nullable(),
      os_version: z.string().nullable(),
      app_version: z.string().nullable(),
      integrity_verdict: z.string().nullable(),
      integrity_checked_at: AtOrNull,
      trusted_at: AtOrNull,
      first_seen_at: At,
      last_seen_at: At,
      /** Masked; revealed with `{device_id}` and `last_ip` on the reveal endpoint. */
      last_ip: Masked,
      last_city: z.string().nullable(),
      revoked_at: AtOrNull,
    })
    .strict(),
  sessions: z
    .object({
      id: z.uuid(),
      device_id: z.uuid().nullable(),
      /** P-1210: `web` or `app`, as asserted at sign-in (TRX-303); sessions before P-0517 read `app`. */
      client_kind: z.enum(['web', 'app']),
      auth_method: z.string(),
      created_at: At,
      last_used_at: At,
      absolute_expires_at: At,
      ip: Masked,
      city: z.string().nullable(),
      revoked_at: AtOrNull,
      revoke_reason: z.string().nullable(),
    })
    .strict(),
  login_attempts: z
    .object({
      id: BigintText,
      method: z.string(),
      success: z.boolean(),
      failure_reason: z.string().nullable(),
      ip: Masked,
      created_at: At,
    })
    .strict(),
  new_device_challenges: z
    .object({
      id: z.uuid(),
      device_id: z.uuid(),
      confirmed_at: AtOrNull,
      alert_email_sent_at: AtOrNull,
      answer: z.string(),
      answered_at: AtOrNull,
      fraud_review_case_id: z.uuid().nullable(),
      created_at: At,
    })
    .strict(),
  lockouts: z
    .object({
      id: z.uuid(),
      subject_kind: z.string(),
      reason: z.string(),
      locked_at: At,
      locked_until: At,
      cleared_at: AtOrNull,
    })
    .strict(),
  password_resets: z
    .object({
      id: z.uuid(),
      requested_ip: Masked,
      requested_at: At,
      completed_at: AtOrNull,
      signed_out_others: z.boolean(),
      source: z.string(),
    })
    .strict(),
  oauth_identities: z
    .object({
      id: z.uuid(),
      provider: z.string(),
      provider_email: Masked,
      email_verified: z.boolean(),
      is_private_relay: z.boolean(),
      name_shared: z.boolean(),
      linked_via: z.string(),
      linked_at: At,
      last_used_at: AtOrNull,
      unlinked_at: AtOrNull,
    })
    .strict(),
  /** `set_at`, `breach_checked_at` and `must_change` only: never the hash (rule 5). */
  password: z.object({ set_at: At, breach_checked_at: At, must_change: z.boolean() }).strict(),
  push_tokens: z
    .object({
      id: z.uuid(),
      device_id: z.uuid().nullable(),
      provider: z.string(),
      /** The token's last four characters only. */
      token_last4: z.string(),
      platform: z.string(),
      os_permission: z.string(),
      is_active: z.boolean(),
      last_success_at: AtOrNull,
      invalidated_at: AtOrNull,
      created_at: At,
    })
    .strict(),
}).openapi('Member360DevicesTab');

// ---- Consents -----------------------------------------------------------------------------

const ConsentDocument = z
  .object({ kind: z.string(), version: z.string(), locale: z.string() })
  .strict()
  .nullable();

export const Member360ConsentsTabSchema = tabSchema('consents', {
  /** `v_current_consents`: the newest row per kind. */
  current: z
    .object({
      kind: z.string(),
      action: z.string(),
      version: z.string(),
      document: ConsentDocument,
      created_at: At,
    })
    .strict(),
  /** The append-only `consent_records`; IP and user agent masked, revealed per row. */
  history: z
    .object({
      id: z.uuid(),
      kind: z.string(),
      action: z.string(),
      version: z.string(),
      document: ConsentDocument,
      screen_code: z.string(),
      ip: Masked,
      user_agent: Masked,
      created_at: At,
    })
    .strict(),
}).openapi('Member360ConsentsTab');

// ---- Audit --------------------------------------------------------------------------------

/**
 * `admin_audit_log` rows whose target is this member (`target_type = 'users'`). `before` and
 * `after` are masked by the writer; the acting admin's address and user agent are masked here.
 */
export const Member360AuditTabSchema = tabSchema('audit', {
  entries: z
    .object({
      id: BigintText,
      created_at: At,
      actor_kind: z.string(),
      admin_id: z.uuid().nullable(),
      session_id: z.uuid().nullable(),
      permission_key: z.string().nullable(),
      action: z.string(),
      reason: z.string().nullable(),
      approval_id: z.uuid().nullable(),
      before: z.record(z.string(), z.unknown()).nullable(),
      after: z.record(z.string(), z.unknown()).nullable(),
      ip: Masked,
      user_agent: Masked,
      request_id: z.string().nullable(),
    })
    .strict(),
}).openapi('Member360AuditTab');

// ---- Billing (MOD-05-API-03b) --------------------------------------------------------------

/** US cents. */
const Cents = z.number().int();
const Uuid = z.uuid();
const UuidOrNull = Uuid.nullable();
const Count = z.number().int().nonnegative();

/**
 * Needs `billing.read`; opening it writes `member.tab.view`. No card data (`card_brand`,
 * `card_last4`), no stored document keys, no provider payloads; provider customer ids show their
 * last four characters only.
 */
export const Member360BillingTabSchema = tabSchema('billing', {
  subscriptions: z
    .object({
      id: Uuid,
      plan_code: z.string(),
      provider: z.string(),
      environment: z.string(),
      status: z.string(),
      current_period_start: At,
      current_period_end: At,
      trial_start: AtOrNull,
      trial_end: AtOrNull,
      cancel_at_period_end: z.boolean(),
      cancelled_at: AtOrNull,
      cancel_reason: z.string().nullable(),
      cancel_reasons: z.array(z.string()),
      grace_ends_at: AtOrNull,
      scheduled_plan_code: z.string().nullable(),
      scheduled_change_at: AtOrNull,
      paused_at: AtOrNull,
      paused_reason: z.string().nullable(),
      lapsed_at: AtOrNull,
      latest_event_at: At,
      created_at: At,
      updated_at: At,
    })
    .strict(),
  /** The events of the member's subscriptions; never the provider payload (`details`). */
  subscription_events: z
    .object({
      id: BigintText,
      subscription_id: Uuid,
      event: z.string(),
      from_plan: z.string().nullable(),
      to_plan: z.string().nullable(),
      occurred_at: At,
      created_at: At,
    })
    .strict(),
  transactions: z
    .object({
      id: Uuid,
      subscription_id: UuidOrNull,
      product_id: z.number().int(),
      provider: z.string(),
      environment: z.string(),
      kind: z.string(),
      status: z.string(),
      amount_usd_cents: Cents,
      proration_credit_usd_cents: Cents,
      tax_usd_cents: Cents,
      fee_usd_cents: Cents.nullable(),
      charged_amount_minor: z.number().int().nullable(),
      charged_currency: z.string().nullable(),
      /** P-1331 (TRX-030, GAP-STD15-02): the charged amount pre-formatted (`$9.75`, `15000.00 NGN`); null when it cannot be formatted. */
      charged_display: z.string().nullable(),
      settlement_asset: z.string(),
      crypto_network: z.string().nullable(),
      payment_method: z.string(),
      three_ds_required: z.boolean(),
      three_ds_result: z.string().nullable(),
      failure_code: z.string().nullable(),
      ip_country: z.string().nullable(),
      occurred_at: At,
      created_at: At,
    })
    .strict(),
  invoices: z
    .object({
      id: Uuid,
      transaction_id: Uuid,
      number: z.string(),
      line_description: z.string(),
      subtotal_usd_cents: Cents,
      credit_usd_cents: Cents,
      total_usd_cents: Cents,
      billed_via: z.string(),
      issued_at: At,
    })
    .strict(),
  refunds: z
    .object({
      id: Uuid,
      transaction_id: Uuid,
      public_ref: z.string(),
      amount_usd_cents: Cents,
      reason: z.string(),
      status: z.string(),
      initiated_by: z.string(),
      admin_id: UuidOrNull,
      approval_id: UuidOrNull,
      failure_message: z.string().nullable(),
      attempts: z.number().int(),
      access_action: z.string().nullable(),
      created_at: At,
      completed_at: AtOrNull,
    })
    .strict(),
  /** Never the evidence or its stored document. */
  disputes: z
    .object({
      id: Uuid,
      transaction_id: Uuid,
      reason: z.string(),
      amount_usd_cents: Cents,
      fee_usd_cents: Cents.nullable(),
      status: z.string(),
      evidence_due_by: AtOrNull,
      evidence_submitted_at: AtOrNull,
      decision: z.string().nullable(),
      decided_by: UuidOrNull,
      decided_at: AtOrNull,
      closed_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  grants: z
    .object({
      id: Uuid,
      source: z.string(),
      source_id: UuidOrNull,
      plan_code: z.string().nullable(),
      grants_verified: z.boolean(),
      starts_at: At,
      ends_at: AtOrNull,
      revoked_at: AtOrNull,
      revoke_reason: z.string().nullable(),
      admin_id: UuidOrNull,
      created_at: At,
    })
    .strict(),
  /** Never `identity_key_hash`. */
  trials: z
    .object({
      id: Uuid,
      plan_code: z.string(),
      provider: z.string(),
      subscription_id: UuidOrNull,
      started_at: At,
      ends_at: At,
      reminder_sent_at: AtOrNull,
      converted_at: AtOrNull,
      cancelled_at: AtOrNull,
    })
    .strict(),
  credits: z
    .object({
      id: Uuid,
      subscription_id: UuidOrNull,
      days: z.number().int(),
      reason: z.string(),
      restriction_id: UuidOrNull,
      applied_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  /** The kept media and conversations as counts. */
  lapse_choices: z
    .object({
      id: Uuid,
      subscription_id: Uuid,
      from_plan: z.string(),
      to_role: z.string(),
      kept_media: Count,
      kept_conversations: Count,
      hide_until: At,
      saved_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  /** Provider customer ids: the last four characters only ('' when shorter than five). */
  customers: z
    .object({
      id: Uuid,
      provider: z.string(),
      customer_id_last4: z.string(),
      revenuecat_app_user_id_last4: z.string().nullable(),
      created_at: At,
    })
    .strict(),
  role_history: z
    .object({
      id: BigintText,
      from_role: z.string().nullable(),
      to_role: z.string(),
      from_plan: z.string().nullable(),
      to_plan: z.string(),
      reason: z.string(),
      actor_kind: z.string(),
      admin_id: UuidOrNull,
      created_at: At,
    })
    .strict(),
  usage_counters: z
    .object({
      metric: z.string(),
      period_start: z.iso.date(),
      period_kind: z.string(),
      count: z.number().int(),
      limit_snapshot: z.number().int().nullable(),
      updated_at: At,
    })
    .strict(),
}).openapi('Member360BillingTab');

// ---- Safety (MOD-05-API-03b) ---------------------------------------------------------------

const Report = z
  .object({
    id: Uuid,
    public_ref: z.string(),
    subject_type: z.string(),
    context: z.string(),
    reason_key: z.string(),
    include_messages: z.boolean(),
    also_blocked: z.boolean(),
    status: z.string(),
    severity: z.number().int(),
    sla_due_at: At,
    case_id: UuidOrNull,
    resolution_code: z.string().nullable(),
    resolved_at: AtOrNull,
    created_at: At,
  })
  .strict();

/**
 * Reports by and against the member (never the reporter's words or the other party), blocks,
 * hides, cases, actions, restrictions, appeals, rule hits, trust signals, identity links,
 * trusted contacts, check-ins and escalations. Opening it writes `member.tab.view`.
 *
 * - Blocks: the other member's id only to a holder of `cases.read` (rule 5: never to support
 *   roles); everyone else gets `block_counts` and an empty `blocks`. The same holds for the other
 *   account of an identity link.
 * - Trusted contacts are never shown, not even masked, to any role: a count only.
 * - Check-ins never carry `safety_checkins.last_coarse_location` (rule 5).
 */
export const Member360SafetyTabSchema = tabSchema('safety', {
  reports_filed: Report,
  reports_received: Report,
  block_counts: z
    .object({
      /** Live blocks the member placed. */
      blocked: Count,
      /** Live blocks placed on the member. */
      blocked_by: Count,
      /** True when the admin holds `cases.read` and `blocks` lists the rows. */
      identities_shown: z.boolean(),
    })
    .strict(),
  blocks: z
    .object({
      id: Uuid,
      direction: z.enum(['blocked', 'blocked_by']),
      other_user_id: Uuid,
      surface: z.string(),
      created_at: At,
      undo_until: At,
      unblocked_at: AtOrNull,
      unblock_via: z.string().nullable(),
    })
    .strict(),
  hidden_counts: z
    .object({
      /** Members who hid this member (`hidden_profiles`). */
      hidden_by: Count,
      /** Members this member hid. */
      hiding: Count,
    })
    .strict(),
  cases: z
    .object({
      id: Uuid,
      kind: z.string(),
      source_table: z.string(),
      source_id: Uuid,
      priority: z.number().int(),
      status: z.string(),
      sla_due_at: At,
      claimed_by: UuidOrNull,
      claimed_at: AtOrNull,
      decided_at: AtOrNull,
      decision: z.string().nullable(),
      auto_decided: z.boolean(),
      escalated_at: AtOrNull,
      created_at: At,
      updated_at: At,
    })
    .strict(),
  actions: z
    .object({
      id: Uuid,
      case_id: UuidOrNull,
      actor_kind: z.string(),
      admin_id: UuidOrNull,
      target_type: z.string(),
      target_id: UuidOrNull,
      action: z.string(),
      reason_code: z.string(),
      note: z.string().nullable(),
      expires_at: AtOrNull,
      reverses_action_id: UuidOrNull,
      approval_id: UuidOrNull,
      created_at: At,
    })
    .strict(),
  restrictions: z
    .object({
      id: Uuid,
      kind: z.string(),
      scope: z.array(z.string()),
      source: z.string(),
      reason_code: z.string(),
      member_message_key: z.string().nullable(),
      action_id: UuidOrNull,
      starts_at: At,
      ends_at: AtOrNull,
      lifted_at: AtOrNull,
      lifted_by: UuidOrNull,
      paid_days_credited: z.number().int(),
      created_at: At,
    })
    .strict(),
  /** The decision, not the member's appeal text (the case shows it). */
  appeals: z
    .object({
      id: Uuid,
      public_ref: z.string(),
      restriction_id: UuidOrNull,
      status: z.string(),
      case_id: UuidOrNull,
      claimed_at: AtOrNull,
      decided_by: UuidOrNull,
      decided_at: AtOrNull,
      decision_note: z.string().nullable(),
      member_message_key: z.string().nullable(),
      created_at: At,
    })
    .strict(),
  rule_hits: z
    .object({
      id: BigintText,
      rule_id: Uuid,
      surface: z.string(),
      subject_ref: UuidOrNull,
      action_taken: z.string(),
      created_at: At,
    })
    .strict(),
  trust_signals: z
    .object({
      id: BigintText,
      signal: z.string(),
      weight: z.number(),
      source_ref: UuidOrNull,
      created_at: At,
    })
    .strict(),
  identity_links: z
    .object({
      id: Uuid,
      /** The other account: shown to a holder of `cases.read` only, else null. */
      other_user_id: UuidOrNull,
      link_type: z.string(),
      confidence: z.number(),
      review_status: z.string(),
      reviewed_by: UuidOrNull,
      reviewed_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  /** Never a name, phone or relationship, to any role: the count of contacts not removed. */
  trusted_contacts: z.object({ count: Count }).strict(),
  /** Never `last_coarse_location` (rule 5). */
  checkins: z
    .object({
      id: Uuid,
      meetup_id: Uuid,
      status: z.string(),
      due_at: At,
      respond_by: At,
      snooze_count: z.number().int(),
      responded_at: AtOrNull,
      response: z.string().nullable(),
      alert_sent_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  /** Never the handling notes, which can carry a contact's details. */
  escalations: z
    .object({
      id: Uuid,
      public_ref: z.string(),
      kind: z.string(),
      checkin_id: UuidOrNull,
      meetup_id: UuidOrNull,
      report_id: UuidOrNull,
      status: z.string(),
      contacts_notified_at: AtOrNull,
      assigned_admin_id: UuidOrNull,
      acknowledged_at: AtOrNull,
      resolved_at: AtOrNull,
      outcome: z.string().nullable(),
      created_at: At,
    })
    .strict(),
}).openapi('Member360SafetyTab');

// ---- Connections (MOD-05-API-03b) ----------------------------------------------------------

/**
 * Metadata only (rule 5): never a message, an intro or DM text, a conversation preview, a
 * Direct Spec note, a group's description or location, a meet-up's title or notes, or a call
 * room. Reactions are counts.
 */
export const Member360ConnectionsTabSchema = tabSchema('connections', {
  matches: z
    .object({
      id: Uuid,
      other_user_id: Uuid,
      kind: z.string(),
      status: z.string(),
      intro_expires_at: At,
      ended_at: AtOrNull,
      ended_reason: z.string().nullable(),
      created_at: At,
      updated_at: At,
    })
    .strict(),
  intro_sessions: z
    .object({
      id: Uuid,
      match_id: Uuid,
      status: z.string(),
      started_at: AtOrNull,
      ends_at: AtOrNull,
      duration_s: z.number().int(),
      untimed: z.boolean(),
      expires_at: At,
      outcome: z.string().nullable(),
      decided_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  conversations: z
    .object({
      id: Uuid,
      other_user_id: Uuid,
      kind: z.string(),
      state: z.string(),
      match_id: UuidOrNull,
      intro_session_id: UuidOrNull,
      opened_via: z.string().nullable(),
      last_message_at: AtOrNull,
      message_count: z.number().int(),
      closed_at: AtOrNull,
      closed_reason: z.string().nullable(),
      created_at: At,
    })
    .strict(),
  /** The member's own seat in each conversation (`conversation_participants`). */
  participations: z
    .object({
      conversation_id: Uuid,
      holds_slot: z.boolean(),
      unread_count: z.number().int(),
      last_read_at: AtOrNull,
      muted_until: AtOrNull,
      archived_at: AtOrNull,
      hidden_at: AtOrNull,
      read_only_reason: z.string().nullable(),
      joined_at: At,
    })
    .strict(),
  dm_requests: z
    .object({
      id: Uuid,
      conversation_id: Uuid,
      direction: z.enum(['sent', 'received']),
      kind: z.string(),
      group_id: UuidOrNull,
      status: z.string(),
      is_cross_border: z.boolean(),
      spam_score: z.number().nullable(),
      created_at: At,
      responded_at: AtOrNull,
      expires_at: At,
    })
    .strict(),
  /** Groups the member owns. */
  groups: z
    .object({
      id: Uuid,
      name: z.string(),
      slug: z.string().nullable(),
      topic: z.string(),
      status: z.string(),
      join_rule: z.string(),
      post_rule: z.string(),
      member_count: z.number().int(),
      max_members: z.number().int(),
      created_at: At,
      deleted_at: AtOrNull,
    })
    .strict(),
  group_memberships: z
    .object({
      group_id: Uuid,
      role: z.string(),
      status: z.string(),
      muted: z.boolean(),
      requested_at: AtOrNull,
      joined_at: AtOrNull,
      left_at: AtOrNull,
      removed_by_admin: UuidOrNull,
    })
    .strict(),
  /** Meet-ups the member created. */
  meetups: z
    .object({
      id: Uuid,
      kind: z.string(),
      conversation_id: UuidOrNull,
      group_id: UuidOrNull,
      venue_id: Uuid,
      starts_at: At,
      ends_at: At,
      capacity: z.number().int().nullable(),
      join_rule: z.string(),
      status: z.string(),
      share_with_trusted: z.boolean(),
      cancelled_at: AtOrNull,
      cancelled_by_kind: z.string().nullable(),
      cancel_reason_code: z.string().nullable(),
      created_at: At,
    })
    .strict(),
  rsvps: z
    .object({
      meetup_id: Uuid,
      status: z.string(),
      added_to_calendar: z.boolean(),
      responded_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  calls: z
    .object({
      id: Uuid,
      conversation_id: Uuid,
      direction: z.enum(['outgoing', 'incoming']),
      kind: z.string(),
      status: z.string(),
      started_at: At,
      answered_at: AtOrNull,
      ended_at: AtOrNull,
      duration_s: z.number().int().nullable(),
      end_reason: z.string().nullable(),
    })
    .strict(),
  /** Reactions the member gave and received, counted by kind; undone ones not counted. */
  reaction_counts: z
    .object({ direction: z.enum(['given', 'received']), kind: z.string(), count: Count })
    .strict(),
  spotlight_turns: z
    .object({
      id: Uuid,
      week_start: z.iso.date(),
      turn_no: z.number().int(),
      is_priority: z.boolean(),
      city_id: z.number().int().nullable(),
      starts_at: At,
      ends_at: At,
      status: z.string(),
      position: z.number().int().nullable(),
      impressions: z.number().int(),
      likes_received: z.number().int(),
      somewhats_received: z.number().int(),
      created_at: At,
    })
    .strict(),
}).openapi('Member360ConnectionsTab');

// ---- Notifications (MOD-05-API-03b) --------------------------------------------------------

/**
 * Preferences by category, push tokens (last four characters), quiet hours, the delivery log and
 * the inbox count. The log gives the template key only: never the params, the recipient, the
 * provider's message id or its error text (rule 3: params can carry names and numbers).
 */
export const Member360NotificationsTabSchema = tabSchema('notifications', {
  preferences: z
    .object({
      category_key: z.string(),
      label_key: z.string(),
      is_transactional: z.boolean(),
      is_marketing: z.boolean(),
      channel: z.string(),
      enabled: z.boolean(),
      updated_at: At,
    })
    .strict(),
  push_tokens: z
    .object({
      id: Uuid,
      device_id: UuidOrNull,
      provider: z.string(),
      token_last4: z.string(),
      platform: z.string(),
      /** The push permission the device last reported. */
      os_permission: z.string(),
      is_active: z.boolean(),
      last_success_at: AtOrNull,
      invalidated_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  settings: z
    .object({
      quiet_hours_enabled: z.boolean(),
      quiet_hours_start: z.string(),
      quiet_hours_end: z.string(),
      updated_at: At,
    })
    .strict(),
  log: z
    .object({
      id: Uuid,
      template_code: z.string().nullable(),
      broadcast_id: UuidOrNull,
      channel: z.string(),
      locale: z.string(),
      status: z.string(),
      silent: z.boolean(),
      provider: z.string().nullable(),
      attempts: z.number().int(),
      scheduled_for: At,
      sent_at: AtOrNull,
      created_at: At,
    })
    .strict(),
  inbox: z.object({ total: Count, unread: Count }).strict(),
  /**
   * The suppressions of the member's own address (matched through `users`, a join key only,
   * TRX-218). The address is not repeated: the member identifies it.
   */
  email_suppressions: z.object({ id: Uuid, reason: z.string(), created_at: At }).strict(),
}).openapi('Member360NotificationsTab');

// ---- Support (MOD-05-API-03b) --------------------------------------------------------------

/** Needs `support.tickets`. The contact address is masked (rule 3). */
export const Member360SupportTabSchema = tabSchema('support', {
  tickets: z
    .object({
      id: Uuid,
      public_ref: z.string(),
      channel: z.string(),
      topic_key: z.string().nullable(),
      help_article_id: UuidOrNull,
      subject: z.string().nullable(),
      contact_email: Masked,
      status: z.string(),
      priority: z.number().int(),
      assigned_admin_id: UuidOrNull,
      first_response_at: AtOrNull,
      reply_due_at: AtOrNull,
      solved_at: AtOrNull,
      csat: z.number().int().nullable(),
      merged_into_id: UuidOrNull,
      created_at: At,
      updated_at: At,
    })
    .strict(),
  feedback: z
    .object({
      id: Uuid,
      rating: z.number().int(),
      text: z.string().nullable(),
      screen_code: z.string().nullable(),
      platform: z.string().nullable(),
      app_version: z.string().nullable(),
      created_at: At,
    })
    .strict(),
  help_votes: z
    .object({
      id: Uuid,
      article_id: Uuid,
      helpful: z.boolean(),
      opened_chat: z.boolean(),
      created_at: At,
    })
    .strict(),
}).openapi('Member360SupportTab');

// ---- Data requests (MOD-05-API-03b) --------------------------------------------------------

/**
 * Each row's state and dates; `detail` is the rest of it for a holder of `privacy.requests` and
 * null for `users.read` alone (§3.2: "status only"). Never a stored file's key or link.
 */
export const Member360DataRequestsTabSchema = tabSchema('data-requests', {
  exports: z
    .object({
      id: Uuid,
      status: z.string(),
      requested_at: At,
      ready_at: AtOrNull,
      link_expires_at: AtOrNull,
      downloaded_at: AtOrNull,
      detail: z
        .object({
          bytes: z.number().int().nullable(),
          error: z.string().nullable(),
          privacy_request_id: UuidOrNull,
        })
        .strict()
        .nullable(),
    })
    .strict(),
  deletions: z
    .object({
      id: Uuid,
      status: z.string(),
      requested_at: At,
      scheduled_for: At,
      cancelled_at: AtOrNull,
      executed_at: AtOrNull,
      /**
       * P-1406: the member's storage objects still waiting to be deleted (rows erased, object
       * deletes pending); an executed deletion is complete only at 0. Read live.
       */
      objects_pending: z.number().int().min(0),
      detail: z
        .object({
          reasons: z.array(z.string()),
          reason_note: z.string().nullable(),
          story_opt_in: z.boolean(),
          reauth_method: z.string().nullable(),
          source: z.string(),
          requested_by_admin: UuidOrNull,
          approval_id: UuidOrNull,
          store_cancel_warned: z.boolean(),
          web_billing_cancelled_at: AtOrNull,
          keep_face_fingerprint: z.boolean(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
  privacy_requests: z
    .object({
      id: Uuid,
      public_ref: z.string(),
      kind: z.string(),
      status: z.string(),
      due_at: At,
      completed_at: AtOrNull,
      created_at: At,
      detail: z
        .object({
          field: z.string().nullable(),
          source: z.string(),
          contact_email: Masked,
          handled_by: UuidOrNull,
          notes: z.string().nullable(),
          identity_verified_at: AtOrNull,
          rejection_reason: z.string().nullable(),
          evidence_count: Count,
        })
        .strict()
        .nullable(),
    })
    .strict(),
  /**
   * P-1464 (TRX-1239): the legal holds covering the member (a hold on them, on a report they made
   * or are reported in, or on a conversation they take part in), newest first. Only for a holder
   * of `privacy.legal_holds` in a scope covering the member: without it the section is left out
   * (not a 403). Never the hold's reason, reference or requester: the whole hold is on A36.
   */
  legal_holds: z
    .object({
      id: Uuid,
      public_ref: z.string(),
      scope_kind: z.enum(['user', 'report', 'conversation']),
      status: z.enum(['pending_approval', 'live', 'rejected', 'released']),
      placed_at: At,
      review_at: At,
      released_at: AtOrNull,
    })
    .strict(),
}).openapi('Member360DataRequestsTab');

// ---- Timeline (MOD-05-API-03b) -------------------------------------------------------------

/**
 * Merged, newest first (`at` desc, ties in a fixed order), from the tables of the other tabs; an
 * item of a tab the admin may not open (billing without `billing.read`, audit without
 * `audit.read`) is left out. Opening a member or a tab is not an item.
 */
export const Member360TimelineTabSchema = tabSchema('timeline', {
  items: Member360TimelineItemSchema,
}).openapi('Member360TimelineTab');

/** One response schema per tab (plan §4.4). */
export const MEMBER_360_TAB_SCHEMAS = {
  profile: Member360ProfileTabSchema,
  media: Member360MediaTabSchema,
  prompts: Member360PromptsTabSchema,
  verification: Member360VerificationTabSchema,
  devices: Member360DevicesTabSchema,
  consents: Member360ConsentsTabSchema,
  audit: Member360AuditTabSchema,
  billing: Member360BillingTabSchema,
  safety: Member360SafetyTabSchema,
  connections: Member360ConnectionsTabSchema,
  notifications: Member360NotificationsTabSchema,
  support: Member360SupportTabSchema,
  'data-requests': Member360DataRequestsTabSchema,
  timeline: Member360TimelineTabSchema,
} as const satisfies Record<Member360Tab, z.ZodType>;

export type Member360TabResponse<T extends Member360Tab = Member360Tab> = z.infer<
  (typeof MEMBER_360_TAB_SCHEMAS)[T]
>;
