import { z } from 'zod';
import { TEMPLATE_CODE_PATTERN } from './notification-templates';
import { IdSchema } from './primitives';

/*
 * The push payload the app receives (1MM-STD-18 section 5; TRX-017, TRX-1175, GAP-STD18-01): the
 * `data` object of every push the worker sends, the Android notification channels (section 2.2)
 * and the iOS interruption levels (section 2.3). The worker builds `data` to this schema and its
 * tests validate every message against it; the app parses a tapped push with it.
 *
 * `data` carries ids and codes only, never personal content (section 5.2 rule 1): no names, no
 * message text, no photo URLs, no e-mail addresses, no tokens. The screen a tap opens fetches
 * what it shows with the member's session.
 */

/**
 * The payload version (section 5.2 rule 3). Adding an optional key keeps it; removing a key or
 * changing its meaning raises it. The app accepts every version it knows; for a higher one it
 * ignores `target`, and a tap opens D16.
 */
export const PUSH_DATA_VERSION = 1;

/** Expo refuses a push whose whole payload exceeds this many bytes (`MessageTooBig`). */
export const PUSH_PAYLOAD_MAX_BYTES = 4096;

/**
 * The ceiling for `data` alone, as UTF-8 JSON: far below the payload limit, so the title and
 * body always fit (section 5.2 rule 2). The field bounds below keep the largest `data` under it
 * (pinned by a test).
 */
export const PUSH_DATA_MAX_BYTES = 1024;

/**
 * The ids a tapped push's screen needs, by name (section 5.2). Ids only; every key optional, and
 * no other key accepted.
 */
export const PUSH_TARGET_KEYS = [
  'conversation_id',
  'match_id',
  'group_id',
  'meetup_id',
  'intro_id',
] as const;
export type PushTargetKey = (typeof PUSH_TARGET_KEYS)[number];

export const PushTargetSchema = z
  .object({
    conversation_id: IdSchema.optional(),
    match_id: IdSchema.optional(),
    group_id: IdSchema.optional(),
    meetup_id: IdSchema.optional(),
    intro_id: IdSchema.optional(),
  })
  .strict();
export type PushTarget = z.infer<typeof PushTargetSchema>;

/**
 * A push's deep link: a screen code as stored in `notification_templates.deep_link` (`D9-Chat`),
 * at most 64 characters, or empty when the push opens D16. Never a URL.
 */
export const PUSH_DEEP_LINK_PATTERN = /^([A-Za-z0-9]{1,16}(-[A-Za-z0-9]{1,24}){0,3})?$/;

const DeepLinkCodeSchema = z
  .string()
  .max(64)
  .regex(PUSH_DEEP_LINK_PATTERN, 'Expected a screen code such as D9-Chat');

const PushDataBaseSchema = z
  .object({
    v: z.literal(PUSH_DATA_VERSION),
    /** `notifications.id`, for receipts, `POST /v1/me/notifications/{id}/opened` and dedupe. */
    notification_id: IdSchema,
    deep_link: DeepLinkCodeSchema,
    target: PushTargetSchema,
    /** `notifications.collapse_key`, when set. */
    collapse_key: z.string().min(1).max(200).optional(),
    /** True for a push delivered in quiet hours (no sound). */
    silent: z.boolean(),
    /** The catalogue template (`N06`); absent on a broadcast. */
    template: z.string().regex(TEMPLATE_CODE_PATTERN).optional(),
    /** The broadcast campaign (`broadcast_campaigns.id`); absent on a template push. */
    broadcast_id: IdSchema.optional(),
  })
  .strict();

/**
 * The `data` object of a push (section 5.2): a template push names its `template`, a broadcast
 * its `broadcast_id`, never both.
 */
export const PushDataSchema = PushDataBaseSchema.superRefine((data, ctx) => {
  if ((data.template === undefined) === (data.broadcast_id === undefined)) {
    ctx.addIssue({
      code: 'custom',
      message: 'Exactly one of template and broadcast_id',
      path: ['template'],
    });
  }
});
export type PushData = z.infer<typeof PushDataSchema>;

/**
 * iOS interruption levels (section 2.3). `timeSensitive` for templates that bypass quiet hours
 * (security alerts, the safety check-in), `passive` for a push delivered silently, `active`
 * otherwise. `critical` is never used.
 */
export const PUSH_INTERRUPTION_LEVELS = ['active', 'passive', 'timeSensitive'] as const;
export const PushInterruptionLevelSchema = z.enum(PUSH_INTERRUPTION_LEVELS);
export type PushInterruptionLevel = z.infer<typeof PushInterruptionLevelSchema>;

/** The level of one push (section 2.3): bypass wins, then silence. */
export const pushInterruptionLevel = (push: {
  bypassQuietHours: boolean;
  silent: boolean;
}): PushInterruptionLevel =>
  push.bypassQuietHours ? 'timeSensitive' : push.silent ? 'passive' : 'active';

/**
 * The Android notification channels (section 2.2): one per notification category, the channel id
 * being the category key. The app creates exactly these at start-up, before it asks for a push
 * token; after a channel exists only its name and description can change, so a change to its
 * importance, visibility or sound means a new id. A test pins the ids to `notification_categories`.
 */
export interface AndroidPushChannel {
  /** The channel id: a `notification_categories.key`. */
  id: string;
  /** The i18n key of the channel name shown in Android settings. */
  nameKey: string;
  importance: 'low' | 'default' | 'high';
  /** `private` hides the content on a secure lock screen when the member chose to hide it. */
  lockScreenVisibility: 'private' | 'public';
  /** `default` plays the device's sound and vibration; `none` neither. */
  sound: 'default' | 'none';
  /** Whether the channel's notifications show the launcher badge. */
  badge: boolean;
}

export const ANDROID_PUSH_CHANNELS: readonly AndroidPushChannel[] = [
  {
    id: 'likes',
    nameKey: 'ncat.likes',
    importance: 'default',
    lockScreenVisibility: 'private',
    sound: 'default',
    badge: true,
  },
  {
    id: 'msgs',
    nameKey: 'ncat.msgs',
    importance: 'high',
    lockScreenVisibility: 'private',
    sound: 'default',
    badge: true,
  },
  {
    id: 'groups',
    nameKey: 'ncat.groups',
    importance: 'default',
    lockScreenVisibility: 'private',
    sound: 'default',
    badge: true,
  },
  {
    id: 'daily',
    nameKey: 'ncat.daily',
    importance: 'low',
    lockScreenVisibility: 'public',
    sound: 'none',
    badge: false,
  },
  {
    id: 'news',
    nameKey: 'ncat.news',
    importance: 'low',
    lockScreenVisibility: 'public',
    sound: 'none',
    badge: false,
  },
  {
    id: 'account',
    nameKey: 'ncat.account',
    importance: 'default',
    lockScreenVisibility: 'private',
    sound: 'default',
    badge: true,
  },
  {
    id: 'billing',
    nameKey: 'ncat.billing',
    importance: 'high',
    lockScreenVisibility: 'private',
    sound: 'default',
    badge: true,
  },
  {
    id: 'security',
    nameKey: 'ncat.security',
    importance: 'high',
    lockScreenVisibility: 'private',
    sound: 'default',
    badge: true,
  },
  {
    id: 'service',
    nameKey: 'ncat.service',
    importance: 'default',
    lockScreenVisibility: 'public',
    sound: 'default',
    badge: false,
  },
];
