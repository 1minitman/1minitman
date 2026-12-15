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
/** A masked personal value (rule 3): `a***@g***.com`, `102.89.*.*`, `Chrome on Android`. */
const Masked = z.string().nullable();
/** `admin_audit_log.id` and `login_attempts.id`: 64-bit numbers sent as text. */
const BigintText = z.string().regex(/^\d{1,19}$/);

/** The tabs of MOD-05-API-03a; MOD-05-API-03b adds the others (P-0405). */
export const MEMBER_360_TABS_03A = [
  'profile',
  'media',
  'prompts',
  'verification',
  'devices',
  'consents',
  'audit',
] as const;
export type Member360Tab = (typeof MEMBER_360_TABS_03A)[number];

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
    /**
     * A main photo is set (`profile_media.is_main`). No URL: the header never points at a stored
     * object, and a quarantined one is never shown.
     */
    has_photo: z.boolean(),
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
     * The newest timeline items, at most `timeline_limit` (`admin.member360_overview_items`).
     * Always empty until the timeline of MOD-05-API-03b exists and gives its item (P-0405).
     */
    timeline: z.array(z.object({}).strict()).max(0),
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

/** Never a storage key or a URL: a quarantined object is never pointed at. */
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
  /** The voice note's metadata; playback is not part of this answer. */
  voice: z
    .object({
      media_id: z.uuid(),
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

/** One response schema per tab (plan §4.4). */
export const MEMBER_360_TAB_SCHEMAS = {
  profile: Member360ProfileTabSchema,
  media: Member360MediaTabSchema,
  prompts: Member360PromptsTabSchema,
  verification: Member360VerificationTabSchema,
  devices: Member360DevicesTabSchema,
  consents: Member360ConsentsTabSchema,
  audit: Member360AuditTabSchema,
} as const satisfies Record<Member360Tab, z.ZodType>;

export type Member360TabResponse<T extends Member360Tab = Member360Tab> = z.infer<
  (typeof MEMBER_360_TAB_SCHEMAS)[T]
>;
