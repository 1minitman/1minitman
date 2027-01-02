import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { TranslationKeySchema } from './i18n';
import { cursorPage } from './pagination';
import { AppLocaleSchema, E164Schema } from './primitives';
import { EXPO_PUSH_TOKEN_PATTERN } from './push-tokens';
import { boundedText } from './text';

/*
 * The admin template endpoints of MOD-11 (MOD-11-API-04a; plan §4, [ADM A25]; TRX-152). Staff
 * read the catalogue, add member templates and edit them. A change of `required_channels` needs a
 * second admin (GAP-MOD11-17); every other field is written at once. `throttle_rule` is read-only
 * until it is structured (GAP-MOD11-01). Preview and the e-mail test send are MOD-11-API-04b.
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

// Preview and test send (MOD-11-API-04b; [ADM A25]; TRX-164). Both render with the renderer that
// `notifications.deliver` uses (`@1minitman/messaging`), so a preview shows what delivery sends.

/** A sample value for one argument of the copy, as a notification's plain params hold them. */
const SampleValueSchema = z.union([boundedText({ min: 0, max: 500 }), z.number(), z.boolean()]);
export const TemplateSampleParamsSchema = z
  .record(
    z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/i, 'Expected an argument name')
      .max(40),
    SampleValueSchema,
  )
  .refine((params) => Object.keys(params).length <= 30, 'At most 30 values');

/** Whose link base fills `{link}`: the website's, or the admin console's (GAP-MOD11-20). */
export const TEMPLATE_RECIPIENT_KINDS = ['member', 'admin'] as const;

const unique = <T>(list: readonly T[]) => new Set(list).size === list.length;

export const AdminTemplatePreviewRequestSchema = z
  .object({
    params: TemplateSampleParamsSchema.default({}),
    /** Default: every app locale. */
    locales: z.array(AppLocaleSchema).min(1).refine(unique, 'Each locale once').optional(),
    /** Default: every channel of the template. Push is the normal form (discreet is slice C). */
    channels: channelList.optional(),
    recipient_kind: z.enum(TEMPLATE_RECIPIENT_KINDS).default('member'),
  })
  .strict()
  .openapi('AdminTemplatePreviewRequest');

/** Why a part did not render; delivery would hold or fail the row for the same reason. */
export const TemplatePartProblemSchema = z
  .discriminatedUnion('code', [
    /** No published string in the locale or in `en` (rule 14). */
    z.object({ code: z.literal('copy_missing') }),
    /** The copy names an argument the sample values do not give. */
    z.object({ code: z.literal('missing_value'), name: z.string() }),
    /** Copy delivery cannot render: not valid ICU, or a date or time argument (GAP-MOD11-19). */
    z.object({ code: z.literal('unrenderable') }),
    /** The copy is not valid ICU. */
    z.object({
      code: z.literal('icu_syntax'),
      message: z.string(),
      line: z.number().int(),
      column: z.number().int(),
    }),
    /** `{link}` needs a link base this API has not been given (GAP-MOD11-20). */
    z.object({ code: z.literal('link_base_missing') }),
  ])
  .openapi('TemplatePartProblem');

export const TemplatePreviewPartSchema = z
  .object({
    /** The rendered text, or null when `problem` says why not. */
    text: z.string().nullable(),
    /** The locale the copy came from: the asked one, or `en` as the fallback (rule 14). */
    copy_locale: AppLocaleSchema.nullable(),
    problem: TemplatePartProblemSchema.nullable(),
  })
  .openapi('TemplatePreviewPart');

export const TemplatePreviewItemSchema = z
  .object({
    locale: AppLocaleSchema,
    channel: NotificationChannelSchema,
    /** The e-mail subject or the push / in-app / WhatsApp title; null for SMS (its body alone). */
    title: TemplatePreviewPartSchema.nullable(),
    body: TemplatePreviewPartSchema,
    /** SMS only: segments of the rendered body (GSM-7 160 / 153, else UCS-2 70 / 67). */
    sms_segments: z.number().int().nonnegative().nullable(),
  })
  .openapi('TemplatePreviewItem');

export const AdminTemplatePreviewSchema = z
  .object({ code: z.string(), items: z.array(TemplatePreviewItemSchema) })
  .openapi('AdminTemplatePreview');

/** The channels a test send can use ([ADM A25]; P-1423, GAP-MOD11-02). */
export const TEST_SEND_CHANNELS = ['email', 'push', 'sms'] as const;

/**
 * A test send ([ADM A25]): always to the calling admin's own destination, which no field or
 * header can change: their address for e-mail, their own push token or verified SMS number
 * (`/admin/v1/me/test-destinations`, P-1423) for push and SMS. What is sent starts with "[TEST] ".
 */
export const AdminTemplateTestSendRequestSchema = z
  .object({
    locale: AppLocaleSchema,
    params: TemplateSampleParamsSchema.default({}),
    recipient_kind: z.enum(TEMPLATE_RECIPIENT_KINDS).default('member'),
    /** P-1423 (TRX-1198): e-mail unless said; the template must list the channel. */
    channel: z.enum(TEST_SEND_CHANNELS).default('email'),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminTemplateTestSendRequest');

export const AdminTemplateTestSendSchema = z
  .object({
    /** The caller's own destination, masked. */
    sent_to: z.string(),
    /** The e-mail's subject, the push's title, or the SMS's text; each starts with "[TEST] ". */
    subject: z.string(),
  })
  .openapi('AdminTemplateTestSend');

/**
 * P-1423 (TRX-1198; GAP-MOD11-02): the calling admin's own push and SMS test destinations, masked.
 * `sms_pending` is a number sent a code and not yet confirmed; it receives no test send.
 */
export const AdminTestDestinationsSchema = z
  .object({
    push: z.string().nullable(),
    sms: z.string().nullable(),
    sms_pending: z.string().nullable(),
  })
  .openapi('AdminTestDestinations');

/** An Expo push token of the admin's own test device, pasted from a build that shows it. */
export const AdminTestPushDestinationSchema = z
  .object({
    token: z.string().regex(EXPO_PUSH_TOKEN_PATTERN, 'Expected an Expo push token'),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminTestPushDestination');

/** A number for SMS tests: a one-time code is sent to it, and only a confirmed number is kept. */
export const AdminTestSmsDestinationSchema = z
  .object({ number: E164Schema, reason: AdminReasonSchema })
  .strict()
  .openapi('AdminTestSmsDestination');

export const AdminTestSmsCodeSentSchema = z
  .object({
    /** The number the code went to, masked. */
    sent_to: z.string(),
    expires_at: z.iso.datetime(),
  })
  .openapi('AdminTestSmsCodeSent');

export const AdminTestSmsVerifySchema = z
  .object({
    code: z.string().regex(/^[0-9]{6}$/, 'Expected the six-digit code'),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminTestSmsVerify');

export const AdminTestDestinationChannelParamsSchema = z.object({
  channel: z.enum(['push', 'sms']),
});

export const AdminTestDestinationDeleteSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminTestDestinationDelete');
