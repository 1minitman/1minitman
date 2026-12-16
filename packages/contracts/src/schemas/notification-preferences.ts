import { z } from '@hono/zod-openapi';

// NT1: a member's notification preferences, quiet hours and discreet mode (MOD-11-API-03;
// MOD-11 rules 4–9; TRX-037, TRX-190; GAP-MOD11-03).

/**
 * The channels a member can switch per category (TRX-190 (1)): in-app has no switch, since the
 * inbox holds a row for every push (TRX-151), and member SMS is not in v1.
 */
export const PREFERENCE_CHANNELS = ['push', 'email'] as const;
export type PreferenceChannel = (typeof PREFERENCE_CHANNELS)[number];

/** A category key of `notification_categories` (categories change by migration). */
export const NotificationCategoryKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/)
  .openapi({ example: 'likes' });

/** "HH:MM", 24-hour, in the member's time zone (`profiles.timezone`, applied by the worker). */
export const QUIET_HOURS_TIME_PATTERN = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const QuietTimeSchema = z
  .string()
  .regex(QUIET_HOURS_TIME_PATTERN)
  .openapi({ description: '"HH:MM", 24-hour, local time.', example: '23:00' });

/**
 * What NT1 shows for the phone's permission, from the member's active push tokens (TRX-190 (8)):
 * `granted` when one is `granted` or `provisional`, else `denied` when one is `denied`, else
 * `not_registered` (no token yet).
 */
export const PUSH_PERMISSION_SUMMARIES = ['granted', 'denied', 'not_registered'] as const;
export type PushPermissionSummary = (typeof PUSH_PERMISSION_SUMMARIES)[number];

export const PreferenceSwitchSchema = z
  .object({
    channel: z.enum(PREFERENCE_CHANNELS),
    /** The value in force: the member's switch, else the category default; locked reads true. */
    enabled: z.boolean(),
    /** Transactional category or a required channel of one of its templates (rule 5). */
    locked: z.boolean(),
  })
  .openapi('NotificationPreferenceSwitch');

export const PreferenceCategorySchema = z
  .object({
    key: NotificationCategoryKeySchema,
    label_key: z.string(),
    is_transactional: z.boolean(),
    /** `news`: off by default, and on only with a current `marketing` consent (rule 6). */
    is_marketing: z.boolean(),
    /**
     * The channels its active templates use, among push and e-mail (both for a marketing
     * category, whose messages are broadcasts); may be empty.
     */
    switches: z.array(PreferenceSwitchSchema),
  })
  .openapi('NotificationPreferenceCategory');

export const QuietHoursSchema = z
  .object({ enabled: z.boolean(), start: QuietTimeSchema, end: QuietTimeSchema })
  .openapi('QuietHours');
export type QuietHours = z.infer<typeof QuietHoursSchema>;

export const NotificationPreferencesSchema = z
  .object({
    /** In `sort` order. */
    categories: z.array(PreferenceCategorySchema),
    quiet_hours: QuietHoursSchema,
    discreet_mode: z.boolean(),
    /** A current `marketing` consent is on record (`news` needs it, rule 6). */
    marketing_consent: z.boolean(),
    push_permission: z.enum(PUSH_PERMISSION_SUMMARIES),
  })
  .openapi('NotificationPreferences');
export type NotificationPreferences = z.infer<typeof NotificationPreferencesSchema>;

export const PreferenceChangeSchema = z
  .object({
    category: NotificationCategoryKeySchema,
    channel: z.enum(PREFERENCE_CHANNELS),
    enabled: z.boolean(),
  })
  .strict()
  .openapi('NotificationPreferenceChange');
export type PreferenceChange = z.infer<typeof PreferenceChangeSchema>;

const QuietHoursChangeSchema = z
  .object({ enabled: z.boolean(), start: QuietTimeSchema, end: QuietTimeSchema })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'change at least one field' })
  .openapi('QuietHoursChange');

/**
 * `PUT /v1/me/notification-preferences`: any of the three parts; what is left out stays as it
 * is. One transaction: a refused change saves nothing (TRX-190 (5)).
 */
export const NotificationPreferencesUpdateSchema = z
  .object({
    preferences: z.array(PreferenceChangeSchema).min(1).max(64),
    quiet_hours: QuietHoursChangeSchema,
    discreet_mode: z.boolean(),
  })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'change at least one field' })
  .openapi('NotificationPreferencesUpdate');
export type NotificationPreferencesUpdate = z.infer<typeof NotificationPreferencesUpdateSchema>;
