import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, CursorQuerySchema } from './pagination';
import { PRIVACY_EVIDENCE_MAX_LISTED } from './privacy-evidence';
import { boundedText } from './text';

/*
 * A36 privacy request register (MOD-16-API-05b; MOD-16 plan §4.1, rules 21, 22 and 28–30;
 * [ADM A36]; TRX-481; GAP-MOD16-31 and GAP-MOD16-39; coordinator rulings of 20 Dec 2026). The
 * requester's address is always masked; a full address is an audited reveal (GAP-MOD16-55).
 */

const At = z.iso.datetime();

/** `privacy_request_t` [SQL], in its order. */
export const PRIVACY_REQUEST_KINDS = [
  'access',
  'export',
  'rectify',
  'erase_account',
  'erase_sensitive',
  'object',
  'restrict_processing',
] as const;
export const PrivacyRequestKindSchema = z.enum(PRIVACY_REQUEST_KINDS).openapi('PrivacyRequestKind');
export type PrivacyRequestKind = z.infer<typeof PrivacyRequestKindSchema>;

/** `privacy_requests.status` CHECK [SQL]. */
export const PRIVACY_REQUEST_STATUSES = [
  'open',
  'in_progress',
  'completed',
  'rejected',
  // 0220 (P-0758, GAP-MOD16-45): withdrawn by the requester, recorded by the DPO; closed.
  'withdrawn',
] as const;
export const PrivacyRequestStatusSchema = z
  .enum(PRIVACY_REQUEST_STATUSES)
  .openapi('PrivacyRequestStatus');
export type PrivacyRequestStatus = z.infer<typeof PrivacyRequestStatusSchema>;

/** `privacy_requests.source` CHECK [SQL]. */
export const PRIVACY_REQUEST_SOURCES = ['app', 'web_form', 'email', 'admin'] as const;
export const PrivacyRequestSourceSchema = z
  .enum(PRIVACY_REQUEST_SOURCES)
  .openapi('PrivacyRequestSource');

export const AdminPrivacyRequestsQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    status: PrivacyRequestStatusSchema.optional(),
    kind: PrivacyRequestKindSchema.optional(),
    source: PrivacyRequestSourceSchema.optional(),
    user_id: z.uuid().optional(),
    overdue: z
      .enum(['true', 'false'])
      .optional()
      .openapi({ description: '`true`: only open or in-progress requests past `due_at`.' }),
  })
  .openapi('AdminPrivacyRequestsQuery');

/** One `privacy_requests` row as A36 shows it. */
export const AdminPrivacyRequestSchema = z
  .object({
    id: z.uuid(),
    public_ref: z.string().openapi({ description: 'PR-n.' }),
    kind: PrivacyRequestKindSchema,
    field: z.string().nullable(),
    status: PrivacyRequestStatusSchema,
    source: PrivacyRequestSourceSchema,
    user_id: z.uuid().nullable(),
    contact_email: z
      .string()
      .nullable()
      .openapi({
        description:
          'The requester’s address, always masked: a full address is an audited reveal ' +
          '(GAP-MOD16-55; 1MM-DB-06 §9).',
      }),
    contact_email_masked: z.boolean(),
    contact_submission_id: z.uuid().nullable(),
    identity_verified_at: At.nullable(),
    due_at: At,
    created_at: At,
    completed_at: At.nullable(),
    handled_by: z.uuid().nullable(),
    notes: z.string().nullable(),
    rejection_reason: z.string().nullable(),
    evidence_count: z.number().int().nonnegative(),
    deletion_id: z
      .uuid()
      .nullable()
      .openapi({
        description:
          'For `erase_account`: the member’s scheduled or executed deletion of source ' +
          '`privacy_request` that this request completed into, if any.',
      }),
  })
  .strict()
  .openapi('AdminPrivacyRequest');

export const AdminPrivacyRequestsSchema = cursorPage(AdminPrivacyRequestSchema)
  .strict()
  .openapi('AdminPrivacyRequests');

/** `POST /privacy/requests`: a request the DPO logs (rule 29). */
export const AdminPrivacyRequestCreateSchema = z
  .object({
    kind: PrivacyRequestKindSchema,
    source: z.enum(['email', 'admin']).openapi({
      description: '`email`: received at the privacy mailbox; `admin`: raised by staff.',
    }),
    user_id: z.uuid().optional(),
    contact_email: z.email().max(254).optional(),
    field: boundedText({ min: 1, max: 100 }).optional(),
    notes: boundedText({ min: 1, max: 2000, multiline: true }).optional(),
    reason: AdminReasonSchema,
  })
  .strict()
  .refine((body) => body.user_id !== undefined || body.contact_email !== undefined, {
    path: ['user_id'],
    message: 'A member or an address is required',
  })
  .openapi('AdminPrivacyRequestCreate');

/** `PATCH /privacy/requests/{id}`: progress, notes, identity (rule 22; GAP-MOD16-39). */
export const AdminPrivacyRequestPatchSchema = z
  .object({
    status: z.literal('in_progress').optional(),
    notes: boundedText({ min: 1, max: 2000, multiline: true }).optional(),
    identity_verified: z
      .literal(true)
      .optional()
      .openapi({
        description:
          'Records that the requester’s identity is confirmed (once). The request’s `held` ' +
          'exports become `requested` in the same transaction (GAP-MOD16-39).',
      }),
    evidence_media_ids: z
      .array(z.uuid())
      .max(PRIVACY_EVIDENCE_MAX_LISTED)
      .optional()
      .openapi({
        description:
          'The request’s evidence list, whole (P-0759, rule 28): processed files uploaded to this ' +
          'request, each once. Only while the request is open or in progress. An id already on ' +
          'the list may stay after its file was purged.',
      }),
    reason: AdminReasonSchema,
  })
  .strict()
  .openapi('AdminPrivacyRequestPatch');

/** `POST /privacy/requests/{id}/complete`: the note is required (rule 21). */
export const AdminPrivacyRequestCompleteSchema = z
  .object({ note: AdminReasonSchema })
  .strict()
  .openapi('AdminPrivacyRequestComplete');

/** `POST /privacy/requests/{id}/reject`: the reason is required (rule 21). */
export const AdminPrivacyRequestRejectSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminPrivacyRequestReject');

/** `POST /privacy/requests/{id}/withdraw`: the requester's reason, as the DPO records it (P-0758). */
export const AdminPrivacyRequestWithdrawSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminPrivacyRequestWithdraw');

/** `POST /privacy/requests/{id}/rectify-birth-date` (P-0757, MOD-16 rule 28). */
export const AdminBirthDateRectifySchema = z
  .object({
    birth_date: z.iso.date().openapi({ description: 'The corrected birth date (YYYY-MM-DD).' }),
    reason: AdminReasonSchema,
    approver_id: z.uuid().optional(),
  })
  .strict()
  .openapi('AdminBirthDateRectify');

/** `POST /privacy/requests/{id}/reveal`: the reason is required (P-0713; GAP-MOD16-55). */
export const AdminPrivacyRequestRevealRequestSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('AdminPrivacyRequestRevealRequest');

/**
 * The requester's address, unmasked; null when the request names none. `reveal_until` is when the
 * console masks it again: now + `admin.pii_reveal_seconds`, as MOD-05's reveal. Served with
 * `Cache-Control: no-store`.
 */
export const AdminPrivacyRequestRevealSchema = z
  .object({
    request_id: z.uuid(),
    contact_email: z.string().nullable(),
    reveal_until: z.iso.datetime({ offset: true }),
  })
  .strict()
  .openapi('AdminPrivacyRequestReveal');
export type AdminPrivacyRequestReveal = z.infer<typeof AdminPrivacyRequestRevealSchema>;
