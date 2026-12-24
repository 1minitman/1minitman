import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { CursorQuerySchema, cursorPage } from './pagination';
import { AppLocaleSchema } from './primitives';
import { PublicFormEnvelopeSchema } from './public-forms';

/*
 * Careers: the website's job application and the admin's applications (MOD-15-API-09 part a,
 * P-0859; TRX-633; [WEB W30], [ADM A29]; MOD-15 rule 20). The application runs the public form
 * pipeline (`careers_apply`); its CV is a `cv` upload that must be clean. Staff read applications
 * under `applications.read`, and edit them or open a CV under `applications.manage`; a CV opens
 * only by a signed, short-lived download after a reason.
 */

/** `job_applications.status` CHECK [SQL]. */
export const JOB_APPLICATION_STATUSES = [
  'received',
  'reviewing',
  'interview',
  'offer',
  'hired',
  'not_progressed',
  'withdrawn',
] as const;

/** `job_applications.right_to_work` CHECK [SQL]. */
export const RIGHT_TO_WORK_VALUES = ['yes', 'no', 'needs_sponsorship'] as const;

const EmailField = z.string().trim().min(3).max(254).pipe(z.email());
const Instant = z.iso.datetime({ offset: true });

export const CareerApplicationRequestSchema = z
  .object({
    ...PublicFormEnvelopeSchema.shape,
    full_name: z.string().trim().min(1).max(120),
    email: EmailField,
    phone: z
      .string()
      .regex(/^\+[1-9][0-9]{6,14}$/)
      .optional()
      .meta({ description: 'E.164.' }),
    current_location: z.string().trim().min(1).max(120).optional(),
    cv_upload_id: z.uuid().meta({
      description:
        'A `cv` upload from `POST /public/v1/uploads`; it must be clean (409 otherwise).',
    }),
    links: z
      .array(z.url({ protocol: /^https$/ }).max(500))
      .max(3)
      .optional(),
    cover_note: z.string().trim().max(2000).optional(),
    right_to_work: z.enum(RIGHT_TO_WORK_VALUES).optional(),
    heard_from: z.string().trim().max(120).optional(),
    /** The privacy notice ([WEB W30]'s first consent): the form cannot be sent without it. */
    consent_privacy: z.literal(true),
    /** [WEB W30]'s second consent: keep the application for future roles (DN-15). */
    consent_future_roles: z.boolean(),
    locale: AppLocaleSchema,
  })
  .meta({ id: 'CareerApplicationRequest' });

export const CareerApplicationReceiptSchema = z
  .object({ reference: z.string().meta({ description: '`J-n`.' }) })
  .meta({ id: 'CareerApplicationReceipt' });

export const AdminApplicationListQuerySchema = CursorQuerySchema.extend({
  status: z.enum(JOB_APPLICATION_STATUSES).optional(),
});

export const AdminApplicationSchema = z
  .object({
    id: z.uuid(),
    job_id: z.uuid(),
    reference: z.string(),
    full_name: z.string(),
    /** Masked: the first character and the domain (`a***@example.com`) [ADM A29]. */
    email_masked: z.string(),
    current_location: z.string().nullable(),
    right_to_work: z.enum(RIGHT_TO_WORK_VALUES).nullable(),
    status: z.enum(JOB_APPLICATION_STATUSES),
    consent_at: Instant,
    consent_future_roles: z.boolean(),
    retention_until: Instant.nullable(),
    created_at: Instant,
    /** The CV's scan: it opens only when `clean` (rule 20). */
    cv_scan_status: z.enum(['pending', 'clean', 'infected', 'rejected_type']).nullable(),
    internal_notes: z.string().nullable(),
    version: z.string().meta({ description: 'The `ETag` an edit sends back.' }),
  })
  .meta({ id: 'AdminApplication' });

export const AdminApplicationPageSchema = cursorPage(AdminApplicationSchema).meta({
  id: 'AdminApplicationList',
});

export const AdminApplicationPatchSchema = z
  .object({
    reason: AdminReasonSchema,
    status: z.enum(JOB_APPLICATION_STATUSES).optional(),
    internal_notes: z.string().trim().max(5000).nullable().optional(),
  })
  .strict()
  .refine((body) => body.status !== undefined || body.internal_notes !== undefined, {
    message: 'Nothing to change',
    path: ['status'],
  })
  .meta({ id: 'AdminApplicationPatch' });

export const AdminApplicationCvRequestSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .meta({ id: 'AdminApplicationCvRequest' });

export const AdminApplicationCvSchema = z
  .object({
    url: z.url().meta({
      description:
        'A signed GET that downloads the CV (`Content-Disposition: attachment`), never shown inline.',
    }),
    expires_at: Instant,
  })
  .meta({ id: 'AdminApplicationCv' });
