import { z } from '@hono/zod-openapi';
import { AppLocaleSchema } from './primitives';
import { PublicFormEnvelopeSchema } from './public-forms';

/*
 * The website's investor enquiry and story share (MOD-15-API-09 part b, P-0913; TRX-688; [WEB §5.5],
 * [WEB W27], [WEB §3.12]; rulings of api-coordinator, 23 Dec 2026). Both run the public form
 * pipeline and are stored as `contact_submissions` (kind `investor`, kind `story`). A story's second
 * partner confirms or declines it by the token in W08; the first confirms by sending the form.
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
      description: 'Gets W08, the link to confirm or decline the story. Not the sender’s address.',
    }),
    city: z.string().trim().min(1).max(80),
    how_you_met: z.string().trim().min(1).max(2000),
    consents: StoryConsentsSchema,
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
