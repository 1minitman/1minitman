import { z } from '@hono/zod-openapi';
import { AppLocaleSchema } from './primitives';
import { PublicFormEnvelopeSchema } from './public-forms';

/*
 * The website's investor enquiry and story share (MOD-15-API-09 part b, P-0913; TRX-688; [WEB §5.5],
 * [WEB W27], [WEB §3.12]; rulings of api-coordinator, 23 Dec 2026). Both run the public form
 * pipeline and are stored as `contact_submissions` (kind `investor`, kind `story`). Each partner of a
 * story confirms or declines it by their own token in W08 (review of #895, H1).
 */

const EmailField = z.string().trim().min(3).max(254).pipe(z.email());

/** [WEB §5.5] item 2: the investor type select. */
export const INVESTOR_TYPES = ['angel', 'vc_fund', 'family_office', 'strategic', 'other'] as const;

export const InvestorContactRequestSchema = z
  .object({
    ...PublicFormEnvelopeSchema.shape,
    name: z.string().trim().min(1).max(120),
    email: EmailField,
    organisation: z.string().trim().min(1).max(160),
    role: z.string().trim().max(120).optional(),
    investor_type: z.enum(INVESTOR_TYPES),
    cheque_range: z.string().trim().max(60).optional().meta({
      description: 'The label of the cheque size option chosen ([WEB §5.5]: labels only, DN-14).',
    }),
    message: z.string().trim().min(20).max(2000),
    heard_from: z.string().trim().max(120).optional(),
    locale: AppLocaleSchema,
  })
  .meta({ id: 'InvestorContactRequest' });

/** [WEB W27]: at most 3 photos with a story share (P-1179, GAP-MOD15-30). */
export const STORY_MAX_PHOTOS = 3;

/** The four consent boxes of the share form ([WEB W27]); publishing the text is required. */
export const StoryConsentsSchema = z
  .object({
    text: z.literal(true),
    photos: z.boolean(),
    first_names: z.boolean(),
    social: z.boolean(),
  })
  .meta({ id: 'StoryConsents' });

export const StorySubmissionRequestSchema = z
  .object({
    ...PublicFormEnvelopeSchema.shape,
    partner1_name: z.string().trim().min(1).max(40).meta({
      description: 'The first name of the partner sending the form (DN-18: first names only).',
    }),
    partner1_email: EmailField,
    partner2_name: z.string().trim().min(1).max(40),
    partner2_email: EmailField.meta({
      description: 'Gets W08, a link to confirm or decline the story; so does `partner1_email`.',
    }),
    city: z.string().trim().min(1).max(80),
    how_you_met: z.string().trim().min(1).max(2000),
    consents: StoryConsentsSchema,
    photo_ids: z.array(z.uuid()).max(STORY_MAX_PHOTOS).optional().meta({
      description:
        'P-1179 (GAP-MOD15-30, [WEB W27]): up to 3 photos from `POST /public/v1/uploads` (purpose `story_photo`), each unused, clean and listed once. Only with `consents.photos` (422 otherwise); a file not yet clean is 409 `media_not_ready`. Each partner’s W08 states how many photos the story includes.',
    }),
    locale: AppLocaleSchema,
  })
  .refine((body) => body.partner1_email.toLowerCase() !== body.partner2_email.toLowerCase(), {
    path: ['partner2_email'],
    message: 'Each partner confirms from their own address',
  })
  .meta({ id: 'StorySubmissionRequest' });

/** The `W-n` reference of the stored enquiry or story share. */
export const WebsiteSubmissionReceiptSchema = z
  .object({ reference: z.string() })
  .meta({ id: 'WebsiteSubmissionReceipt' });

export const STORY_PARTNER_ACTIONS = ['confirm', 'withdraw'] as const;

export const StoryPartnerTokenRequestSchema = z
  .object({
    token: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .meta({ description: 'From the W08 e-mail’s link.' }),
    action: z.enum(STORY_PARTNER_ACTIONS).meta({
      description:
        '`confirm` agrees to the story being used; `withdraw` declines it (never confirmed) or withdraws a confirmation (DN-18).',
    }),
  })
  .meta({ id: 'StoryPartnerTokenRequest' });

export const StoryPartnerTokenResultSchema = z
  .object({ status: z.enum(['confirmed', 'withdrawn']) })
  .meta({ id: 'StoryPartnerTokenResult' });

export type InvestorContactRequest = z.infer<typeof InvestorContactRequestSchema>;
export type StorySubmissionRequest = z.infer<typeof StorySubmissionRequestSchema>;
export type StoryPartnerTokenRequest = z.infer<typeof StoryPartnerTokenRequestSchema>;
