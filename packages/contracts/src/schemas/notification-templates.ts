import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { TranslationKeySchema } from './i18n';
import { cursorPage } from './pagination';
import { AppLocaleSchema } from './primitives';
import { boundedText } from './text';

/*
 * The admin template endpoints of MOD-11 (MOD-11-API-04a; plan §4, [ADM A25]; TRX-152). Staff
 * read the catalogue, add member templates and edit them. A change of `required_channels` needs a
 * second admin (GAP-MOD11-17); every other field is written at once. `throttle_rule` is read-only
 * until it is structured (GAP-MOD11-01); preview and test send are MOD-11-API-04b.
 */

/** `notif_channel_t` [SQL]. */
export const NOTIFICATION_CHANNELS = ['push', 'email', 'sms', 'whatsapp', 'in_app'] as const;
export const NotificationChannelSchema = z.enum(NOTIFICATION_CHANNELS);

/** `notification_templates.code` [SQL]: `^[NW][0-9]{2}$`. */
export const TEMPLATE_CODE_PATTERN = /^[NW][0-9]{2}$/;
/** New member templates take N37–N99 (TRX-059; plan §6): N01–N36 and W01–W08 are seeded. */
export const NEW_TEMPLATE_CODE_PATTERN = /^N(3[7-9]|[4-9][0-9])$/;

const channelList = z
  .array(NotificationChannelSchema)
  .min(1)
  .max(NOTIFICATION_CHANNELS.length)
  .refine((list) => new Set(list).size === list.length, 'Each channel once');

export const AdminTemplateSchema = z
  .object({
    code: z.string(),
    category_key: z.string(),
    channels: z.array(NotificationChannelSchema),
    required_channels: z.array(NotificationChannelSchema),
    trigger_desc: z.string(),
    title_key: z.string(),
    body_key: z.string(),
    deep_link: z.string(),
    email_template: z.string().nullable(),
    /** Free text until GAP-MOD11-01 gives it a structure; read-only here. */
    throttle_rule: z.string(),
    bypass_quiet_hours: z.boolean(),
    is_active: z.boolean(),
    version: z.number().int(),
    updated_at: z.string(),
    /** Locales whose title and body are both published in `i18n_strings`. */
    locales_ready: z.array(AppLocaleSchema),
    /** Rows of this template sent in the last 7 days, every channel. */
    sent_7d: z.number().int().nonnegative(),
  })
  .openapi('AdminTemplate');
export const AdminTemplatePageSchema = cursorPage(AdminTemplateSchema).openapi('AdminTemplatePage');

export const AdminTemplateCodeParamsSchema = z.object({
  code: z.string().regex(TEMPLATE_CODE_PATTERN, 'Expected a template code such as N12'),
});

const editable = {
  channels: channelList,
  title_key: TranslationKeySchema,
  body_key: TranslationKeySchema,
  deep_link: boundedText({ min: 1, max: 200 }),
  email_template: boundedText({ min: 1, max: 80 }).nullable(),
  /** Rule 8: `security` templates only. */
  bypass_quiet_hours: z.boolean(),
  is_active: z.boolean(),
};

/**
 * A new member template. It starts with no required channel: those are set afterwards through an
 * approval, as every change of them is (GAP-MOD11-17). `throttle_rule` starts as `instant`.
 */
export const AdminTemplateCreateSchema = z
  .object({
    code: z.string().regex(NEW_TEMPLATE_CODE_PATTERN, 'New templates take codes N37 to N99'),
    category_key: z.string().min(1).max(40),
    trigger_desc: boundedText({ min: 1, max: 500 }),
    ...editable,
    email_template: editable.email_template.optional(),
    bypass_quiet_hours: editable.bypass_quiet_hours.default(false),
    is_active: editable.is_active.default(true),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminTemplateCreate');

/**
 * Either `required_channels` alone (an approval request, 202) or any of the other fields (written
 * at once, 200), never both in one request (GAP-MOD11-17).
 */
export const AdminTemplatePatchSchema = z
  .object({
    ...editable,
    required_channels: z
      .array(NotificationChannelSchema)
      .max(NOTIFICATION_CHANNELS.length)
      .refine((list) => new Set(list).size === list.length, 'Each channel once'),
  })
  .partial()
  .extend({ reason: AdminReasonSchema, approver_id: z.uuid().optional() })
  .strict()
  .openapi('AdminTemplatePatch');
