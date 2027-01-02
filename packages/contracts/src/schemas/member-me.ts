import { z } from '@hono/zod-openapi';
import { MEMBER_ROLE_VALUES } from './catalogues';
import { PresenceSchema } from './discovery';
import { AppLocaleSchema } from './primitives';
import {
  MediaSlotSchema,
  ProfileSchema,
  PromptsSummarySchema,
  UpgradeProgressSchema,
} from './member-profile';

// The member's own account (MOD-03-API-08; plan §4.1; GAP-MOD03-22, TRX-144): `GET /v1/me`,
// sessions, settings and the read-only entitlements (ruling R2).

export const ACCOUNT_STATUSES = [
  'onboarding',
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
  'deleted',
] as const;
export const PLAN_VALUES = ['free', 'premium', 'gold'] as const;

/** `GET /v1/me`: the base identity fields; MOD-04 adds its blocks to this object. */
/**
 * The tab badges' counts (P-0882; TRX-035, GAP-MOD00-06; [DD §14]), each as the list it opens
 * counts: D8's conversations with unread messages (muted ones too), D1's new likes (MOD-07 rule
 * 21; every member sees the count, D7), D16's unread activity and H7's pending Direct Specs. Raw
 * counts: the app caps what it shows. Group chats have no count here yet (GAP-MOD00-98).
 */
export const MeUnreadSchema = z
  .object({
    chats: z.number().int().nonnegative(),
    likes: z.number().int().nonnegative(),
    activity: z.number().int().nonnegative(),
    requests: z.number().int().nonnegative(),
  })
  .strict()
  .openapi('MeUnread');

export const MeSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    email_verified_at: z.iso.datetime().nullable(),
    first_name: z.string().nullable(),
    last_name: z.string().nullable(),
    status: z.enum(ACCOUNT_STATUSES),
    role: z.enum(MEMBER_ROLE_VALUES),
    plan: z.enum(PLAN_VALUES),
    is_verified: z.boolean(),
    onboarding_step: z.number().int().min(1).max(10),
    onboarding_completed_at: z.iso.datetime().nullable(),
    locale: AppLocaleSchema,
    country: z.string().nullable(),
    /** Only while `status` is `deletion_pending` (rule 26). */
    deletion_scheduled_for: z.iso.datetime().optional(),
    /** MOD-04-API-01: the profile; null until the member has one (sign-up before C1). */
    profile: ProfileSchema.nullable(),
    /** Photo and clip slots with their processing state, by position (no deleted ones). */
    media: z.array(MediaSlotSchema),
    prompts: PromptsSummarySchema,
    upgrade_progress: UpgradeProgressSchema,
    /**
     * D2's own status (GAP-MOD07-41, P-0729): what `PUT /v1/me/status` saved, as that route
     * answers it, so `invisible` without `presence.invisible` reads `online`. `online` and null
     * until the member has a profile or sets a status.
     */
    presence_pref: PresenceSchema,
    /** The status note, at most 40 characters; null when none is set or it was cleared. */
    status_note: z.string().nullable(),
    /** P-0882 (TRX-035): the tab badges' counts, refreshed by the app on the socket's events. */
    unread: MeUnreadSchema,
  })
  .openapi('Me');

/** One entitlement value: a flag, a limit, or `null` for unlimited. */
export const EntitlementValueSchema = z.union([z.boolean(), z.number().int(), z.null()]);

export const MeEntitlementsSchema = z
  .object({
    role: z.enum(MEMBER_ROLE_VALUES),
    plan: z.enum(PLAN_VALUES),
    is_verified: z.boolean(),
    is_restricted: z.boolean(),
    entitlements: z.record(z.string(), EntitlementValueSchema),
  })
  .openapi('MeEntitlements');

export const SESSION_AUTH_METHODS = ['password', 'google', 'apple', 'phone_otp', 'reset'] as const;
export const DEVICE_PLATFORMS = ['ios', 'android', 'web'] as const;

/** PM5: one live session. The IP address is not shown (GAP-MOD03-22). */
export const MemberSessionSchema = z
  .object({
    id: z.uuid(),
    auth_method: z.enum(SESSION_AUTH_METHODS),
    created_at: z.iso.datetime(),
    last_used_at: z.iso.datetime(),
    city: z.string().nullable(),
    device: z
      .object({ platform: z.enum(DEVICE_PLATFORMS), model: z.string().nullable() })
      .nullable(),
    current: z.boolean(),
  })
  .openapi('MemberSession');

export const MemberSessionListSchema = z
  .object({ items: z.array(MemberSessionSchema) })
  .openapi('MemberSessionList');

export const MemberSessionParamSchema = z.object({ id: z.uuid() });

export const THEMES = ['system', 'light', 'dark'] as const;
/** P-1276 (TRX-1050): the 1-Minute Intro length a member needs (D17 Accessibility). */
export const INTRO_TIMES = ['standard', 'extended', 'untimed'] as const;

const settingsFields = {
  theme: z.enum(THEMES),
  data_saver: z.boolean(),
  haptics_enabled: z.boolean(),
  sounds_enabled: z.boolean(),
  /** `null`: follow the device. */
  reduce_motion: z.boolean().nullable(),
  show_active_status: z.boolean(),
  discreet_mode: z.boolean(),
  show_plan_ring: z.boolean(),
  send_read_receipts: z.boolean(),
  /**
   * P-1276 (TRX-1050): the 1-Minute Intro length this member needs. `extended` gives the intro
   * `intro.extended_seconds`; `untimed` takes the timer away. Either member's choice applies to
   * their intros, and nothing tells the other member why.
   */
  intro_time: z.enum(INTRO_TIMES).openapi({
    description:
      "The 1-Minute Intro length you need: standard, extended (more time) or untimed (no timer). Either member's choice applies to the intro (P-1276).",
  }),
  locale: AppLocaleSchema,
  /**
   * P-1034 (TRX-810): D17's two profile switches (`profiles`). `show_distance`: others see how
   * far away you are. `incognito` (Gold, `discovery.incognito`; ADR-0064): only members you liked
   * see you in their specs. The stored choice is answered as set; after Gold ends it is kept but
   * not applied until Gold returns.
   */
  show_distance: z.boolean().openapi({
    description: 'Others see your distance. Your own choice; not a paid feature (P-1034).',
  }),
  incognito: z.boolean().openapi({
    description:
      'Only members you liked see you in their specs. Turning it on needs discovery.incognito (Gold): 403 entitlement otherwise. Kept but not applied while you are not Gold (P-1034).',
  }),
  /**
   * P-1441 (TRX-1216): AS2's "Just need a break?" and D17's pause. While paused nobody finds you
   * and no new contact starts either way (your deck, likes, passes and Direct Specs answer 409
   * `profile_paused`); your matches and chats carry on, and nobody is told.
   */
  paused: z.boolean().openapi({
    description:
      'Pause your profile: nobody finds you and no new contact starts either way; matches and chats carry on and nobody is told. Resume to browse again (P-1441).',
  }),
};

/**
 * D17 settings, with the app language (`users.locale`). Quiet hours belong to MOD-11 (NT1).
 * `coach_tips_done_at`: when C8's first-run coach was finished or skipped, null before (TRX-196).
 */
export const MemberSettingsSchema = z
  .object({
    ...settingsFields,
    coach_tips_done_at: z.iso.datetime().nullable(),
    /** P-1441: when the profile was paused; null while not paused. */
    paused_at: z.iso.datetime().nullable(),
  })
  .openapi('MemberSettings');

/**
 * `PUT /v1/me/settings`: any subset of the fields; the rest stay as they are (GAP-MOD03-22).
 * `coach_tips_done: true` records that C8's coach is done: the server sets `coach_tips_done_at` the
 * first time and keeps it after; it cannot be cleared or dated by the client (TRX-196).
 */
export const MemberSettingsUpdateSchema = z
  .object({ ...settingsFields, coach_tips_done: z.literal(true) })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'change at least one field' })
  .openapi('MemberSettingsUpdate');
export type MemberSettingsUpdate = z.infer<typeof MemberSettingsUpdateSchema>;

/**
 * `PUT /v1/me/password` (PM7, M+; GAP-MOD03-76). `current_password` is checked as at re-auth;
 * `new_password` meets the rule and breach check of E5 and reset (422 `validation` on
 * `new_password`: `too_short`, `too_long`, `breached`). `sign_out_others` has no default: PM7
 * shows it on.
 */
export const MemberPasswordChangeSchema = z
  .object({
    current_password: z.string().min(1).max(1024),
    new_password: z.string().min(1).max(1024),
    sign_out_others: z.boolean(),
  })
  .strict()
  .openapi('MemberPasswordChange');
