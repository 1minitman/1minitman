import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { MEMBER_ROLE_VALUES } from './catalogues';
import { PLAN_VALUES } from './member-me';
import { TEMPLATE_CODE_PATTERN } from './notification-templates';
import { cursorPage } from './pagination';
import { APP_LOCALES, AppLocaleSchema, IsoCountrySchema } from './primitives';
import { boundedText } from './text';

/*
 * Admin broadcasts of MOD-11 (MOD-11-API-05a; plan §4, [ADM A26], rules 15–17; GAP-MOD11-27 to
 * -35, coordinator 10 Dec 2026). Staff write a draft, estimate its reach, ask a second admin to
 * approve it (`notifications.broadcast`), and may cancel it. The fan-out that writes one row per
 * recipient and channel is MOD-11-API-05b; announcements are MOD-11-API-05c.
 */

/** GAP-MOD11-29: a broadcast goes by push, e-mail or in-app; SMS and WhatsApp never. */
export const BROADCAST_CHANNELS = ['push', 'email', 'in_app'] as const;
export const BroadcastChannelSchema = z.enum(BROADCAST_CHANNELS);

/** `broadcast_campaigns.status` [SQL]. */
export const BROADCAST_STATUSES = [
  'draft',
  'pending_approval',
  'scheduled',
  'sending',
  'sent',
  'cancelled',
] as const;
export const BroadcastStatusSchema = z.enum(BROADCAST_STATUSES);

/** GAP-MOD11-34: cancel stops a broadcast in any of these; `sent` and `cancelled` are final. */
export const BROADCAST_CANCELLABLE = ['draft', 'pending_approval', 'scheduled', 'sending'] as const;

/**
 * GAP-MOD11-33: an estimate older than this is stale, and scheduling refuses it. The fallback; the
 * server enforces `notifications.broadcast_estimate_max_age_minutes` (P-1008, TRX-784), seeded at
 * this value.
 */
export const BROADCAST_ESTIMATE_MAX_AGE_MINUTES = 15;

const unique = <T>(list: readonly T[]) => new Set(list).size === list.length;
const listOf = <T extends z.ZodType>(item: T, max: number) =>
  z.array(item).min(1).max(max).refine(unique, 'Each value once');

/**
 * GAP-MOD11-27: the audience filter, from the table's own list (country, city, role, plan,
 * locale, last active). Every key narrows; `{}` is every active member. Unknown keys are refused.
 */
export const BroadcastAudienceSchema = z
  .object({
    countries: listOf(IsoCountrySchema, 50),
    /** `cities.id` [SQL]. */
    city_ids: listOf(z.number().int().positive(), 200),
    roles: listOf(z.enum(MEMBER_ROLE_VALUES), MEMBER_ROLE_VALUES.length),
    plans: listOf(z.enum(PLAN_VALUES), PLAN_VALUES.length),
    locales: listOf(AppLocaleSchema, APP_LOCALES.length),
    /** Signed in within this many days. */
    active_within_days: z.number().int().min(1).max(365),
  })
  .partial()
  .strict()
  .openapi('BroadcastAudience');
export type BroadcastAudience = z.infer<typeof BroadcastAudienceSchema>;

/** One message per locale; `en` is required, and other locales fall back to it (rule 14). */
const perLocale = <T extends z.ZodType>(message: T) =>
  z.object({ en: message, pcm: message.optional(), fr: message.optional() }).strict();

/**
 * GAP-MOD11-28: content written for this broadcast, channel by locale. Each chosen channel needs
 * its own entry, and no other channel may have one.
 */
export const BroadcastContentSchema = z
  .object({
    push: perLocale(
      z
        .object({
          title: boundedText({ min: 1, max: 65 }),
          body: boundedText({ min: 1, max: 180 }),
        })
        .strict(),
    ),
    email: perLocale(
      z
        .object({
          subject: boundedText({ min: 1, max: 120 }),
          body: boundedText({ min: 1, max: 10_000, multiline: true }),
        })
        .strict(),
    ),
    in_app: perLocale(
      z
        .object({
          title: boundedText({ min: 1, max: 80 }),
          body: boundedText({ min: 1, max: 500, multiline: true }),
        })
        .strict(),
    ),
  })
  .partial()
  .strict()
  .openapi('BroadcastContent');
export type BroadcastContent = z.infer<typeof BroadcastContentSchema>;

const channelCounts = z.object({
  push: z.number().int().nonnegative(),
  email: z.number().int().nonnegative(),
  in_app: z.number().int().nonnegative(),
});

/**
 * The reach of a broadcast when it was estimated (rule 15: the approval shows it). `members` is
 * the people reached on at least one channel; `recipients` counts each channel by locale.
 * `excluded` counts members the filter matched and rule 16 left out, by reason.
 */
export const BroadcastEstimateSchema = z
  .object({
    computed_at: z.iso.datetime(),
    members: z.number().int().nonnegative(),
    recipients: z.object({
      push: z.partialRecord(AppLocaleSchema, z.number().int().nonnegative()),
      email: z.partialRecord(AppLocaleSchema, z.number().int().nonnegative()),
      in_app: z.partialRecord(AppLocaleSchema, z.number().int().nonnegative()),
    }),
    excluded: z.object({
      /** Every status but `active` (GAP-MOD11-31). */
      not_active: z.number().int().nonnegative(),
      /** Per channel: the member turned the category off, or its default is off. */
      opted_out: channelCounts,
      /** A marketing category without a current `marketing` consent. */
      no_marketing_consent: z.number().int().nonnegative(),
      /** Per channel: no active push token, or no verified e-mail address. */
      unreachable: channelCounts,
      /** E-mail only: the address is suppressed. */
      suppressed: z.number().int().nonnegative(),
      /** Already sent `notifications.broadcast_max_per_day` broadcasts in the last 24 hours. */
      daily_cap: z.number().int().nonnegative(),
    }),
  })
  .openapi('BroadcastEstimate');
export type BroadcastEstimate = z.infer<typeof BroadcastEstimateSchema>;

export const AdminBroadcastSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    category_key: z.string(),
    channels: z.array(BroadcastChannelSchema),
    audience: BroadcastAudienceSchema,
    template_code: z.string().nullable(),
    content: BroadcastContentSchema.nullable(),
    deep_link: z.string().nullable(),
    /** Null: sent as soon as it is approved. */
    scheduled_for: z.iso.datetime().nullable(),
    status: BroadcastStatusSchema,
    approval_id: z.uuid().nullable(),
    estimate: BroadcastEstimateSchema.nullable(),
    /** Filled by the fan-out (MOD-11-API-05b). */
    stats: z.record(z.string(), z.unknown()),
    created_by: z.uuid().nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    sent_at: z.iso.datetime().nullable(),
    cancelled_at: z.iso.datetime().nullable(),
  })
  .openapi('AdminBroadcast');
export const AdminBroadcastPageSchema =
  cursorPage(AdminBroadcastSchema).openapi('AdminBroadcastPage');

export const AdminBroadcastIdParamsSchema = z.object({ id: z.uuid() });

export const AdminBroadcastListQuerySchema = z.object({
  status: BroadcastStatusSchema.optional(),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const broadcastFields = {
  name: boundedText({ min: 2, max: 120 }),
  category_key: z.string().min(1).max(40),
  channels: listOf(BroadcastChannelSchema, BROADCAST_CHANNELS.length),
  audience: BroadcastAudienceSchema,
  template_code: z
    .string()
    .regex(TEMPLATE_CODE_PATTERN, 'Expected a template code such as N12')
    .nullable(),
  content: BroadcastContentSchema.nullable(),
  deep_link: boundedText({ min: 1, max: 200 }).nullable(),
  scheduled_for: z.iso.datetime().nullable(),
};

/** Exactly one of a template and content [SQL]; content covers exactly the chosen channels. */
const sourceRule = (
  value: {
    channels?: readonly string[];
    template_code?: string | null;
    content?: BroadcastContent | null;
  },
  ctx: z.RefinementCtx,
) => {
  if (value.template_code !== undefined && value.content !== undefined) {
    if ((value.template_code === null) === (value.content === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Give a template or content, not both and not neither',
      });
    }
  }
  if (value.content && value.channels) {
    const written = Object.keys(value.content).sort().join(',');
    if (written !== [...value.channels].sort().join(',')) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Write content for each chosen channel and no other',
      });
    }
  }
};

/** A new draft. */
export const AdminBroadcastCreateSchema = z
  .object({
    ...broadcastFields,
    template_code: broadcastFields.template_code.default(null),
    content: broadcastFields.content.default(null),
    deep_link: broadcastFields.deep_link.default(null),
    scheduled_for: broadcastFields.scheduled_for.default(null),
    reason: AdminReasonSchema,
  })
  .strict()
  .superRefine(sourceRule)
  .openapi('AdminBroadcastCreate');

/**
 * A draft's change; only a draft changes (GAP-MOD11-34). The server checks the template and
 * content rule against the merged draft, and an edit clears the estimate.
 */
export const AdminBroadcastPatchSchema = z
  .object(broadcastFields)
  .partial()
  .extend({ reason: AdminReasonSchema })
  .strict()
  .superRefine(sourceRule)
  .openapi('AdminBroadcastPatch');

/** Ask a second admin to approve the broadcast (rule 15). */
export const AdminBroadcastScheduleSchema = z
  .object({ reason: AdminReasonSchema, approver_id: z.uuid().optional() })
  .strict()
  .openapi('AdminBroadcastSchedule');

export const AdminBroadcastCancelSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminBroadcastCancel');
