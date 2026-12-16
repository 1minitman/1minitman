import { z } from 'zod';
import { AppLocaleSchema } from './primitives';
import { PublicFormEnvelopeSchema } from './public-forms';

// `POST /public/v1/contact` and `POST /public/v1/safety-reports` (MOD-14-API-07, P-0565; TRX-350;
// MOD-14 plan §4.1 lines 218–219, rules 13–22; rulings of api-coordinator, 15 Dec 2026). Both run
// the public form pipeline first; both answer the reference only (rule 18).

/** `contact_kind_t` without `safety`: a safety report has its own form [SQL]. */
export const CONTACT_KINDS = [
  'general',
  'press',
  'investor',
  'partnership',
  'careers',
  'data_request',
  'support',
  'story',
  'accessibility',
  'other',
] as const;
export const ContactKindSchema = z.enum(CONTACT_KINDS).meta({ id: 'ContactKind' });
export type ContactKind = z.infer<typeof ContactKindSchema>;

/** `web_safety_category_t` [SQL]. */
export const WEB_SAFETY_CATEGORIES = [
  'under_18',
  'threats_violence',
  'scam_money',
  'fake_impersonation',
  'harassment',
  'sexual_no_consent',
  'hate',
  'other',
] as const;
export const WebSafetyCategorySchema = z
  .enum(WEB_SAFETY_CATEGORIES)
  .meta({ id: 'WebSafetyCategory' });
export type WebSafetyCategory = z.infer<typeof WebSafetyCategorySchema>;

/** An address a person could receive mail at; anything else is refused (422). */
const EmailField = z.string().trim().min(3).max(254).pipe(z.email());

const UploadIds = z
  .array(z.uuid())
  .max(5)
  .meta({
    description:
      'From `POST /public/v1/uploads` for this form, unused, each at most once; at most ' +
      '`contact.max_attachments` (contact) or `contact.safety_max_attachments` (safety) (422).',
  });

const SourcePage = z.string().max(200).meta({ description: 'The page the form was sent from.' });

export const ContactSubmissionRequestSchema = z
  .object({
    ...PublicFormEnvelopeSchema.shape,
    kind: ContactKindSchema,
    topic: z.string().max(80).optional(),
    name: z.string().trim().min(1).max(120),
    email: EmailField,
    message: z.string().trim().min(1).max(5000),
    extra: z.record(z.string(), z.unknown()).optional().meta({
      description: "The form's own further fields; stored encrypted, never answered back.",
    }),
    upload_ids: UploadIds.optional(),
    locale: AppLocaleSchema,
    source_page: SourcePage.optional(),
  })
  .meta({ id: 'ContactSubmissionRequest' });
export type ContactSubmissionRequest = z.infer<typeof ContactSubmissionRequestSchema>;

export const SafetyReportRequestSchema = z
  .object({
    ...PublicFormEnvelopeSchema.shape,
    category: WebSafetyCategorySchema,
    details: z.string().trim().min(1).max(5000),
    who: z.string().max(200).optional().meta({ description: 'Stored encrypted.' }),
    when: z.string().max(200).optional().meta({ description: 'Stored encrypted.' }),
    email: EmailField.optional().meta({
      description: 'Optional: the report may be anonymous. Given, it gets an acknowledgement.',
    }),
    upload_ids: UploadIds.optional(),
    locale: AppLocaleSchema,
    source_page: SourcePage.optional(),
  })
  .meta({ id: 'SafetyReportRequest' });
export type SafetyReportRequest = z.infer<typeof SafetyReportRequestSchema>;

export const ContactReceiptSchema = z
  .object({
    reference: z.string().meta({
      description: '`W-n` for a contact submission, `SR-n` for a safety report.',
    }),
  })
  .meta({ id: 'ContactReceipt' });
