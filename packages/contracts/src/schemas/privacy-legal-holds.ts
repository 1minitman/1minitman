import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, CursorQuerySchema } from './pagination';
import { boundedText } from './text';

/*
 * A36 legal holds (MOD-16-API-05a; MOD-16 plan §4.1, rules 19, 20 and 27; [ADM A36]; 1MM-DB-06 §7;
 * TRX-480; coordinator rulings of 20 Dec 2026). A hold protects its subject from the moment it is
 * asked for: the row is written `pending_approval` with the request, and has_legal_hold() counts
 * it. Placing and releasing are approval requests under `privacy.legal_holds`. The subject's own
 * data is never returned, only its kind and id.
 */

const At = z.iso.datetime();

/** `legal_holds.scope_kind` CHECK (0001, 0164, 0313, 0356), in that order. */
export const LEGAL_HOLD_SCOPES = [
  'user',
  'report',
  'conversation',
  'contact_submission',
  // P-1058 (TRX-834): an application, so applications.purge can respect a hold (DB-06 row 24).
  'job_application',
  // P-1325 (TRX-1099; after P-1324's 0356): a security incident, so the 7-year incident purge
  // (`security.incidents`) skips an incident a hold names.
  'security_incident',
] as const;
export const LegalHoldScopeSchema = z.enum(LEGAL_HOLD_SCOPES).openapi('LegalHoldScope');
export type LegalHoldScope = z.infer<typeof LegalHoldScopeSchema>;

/** `legal_holds.status` CHECK (0001). */
export const LEGAL_HOLD_STATUSES = ['pending_approval', 'live', 'rejected', 'released'] as const;
export const LegalHoldStatusSchema = z.enum(LEGAL_HOLD_STATUSES).openapi('LegalHoldStatus');
export type LegalHoldStatus = z.infer<typeof LegalHoldStatusSchema>;

export const AdminLegalHoldsQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    status: LegalHoldStatusSchema.optional(),
    scope_kind: LegalHoldScopeSchema.optional(),
    scope_id: z.uuid().optional(),
    review_due: z.enum(['true', 'false']).optional().openapi({
      description: '`true`: only holds still protecting whose `review_at` has passed.',
    }),
  })
  .openapi('AdminLegalHoldsQuery');

/** One `legal_holds` row as A36 shows it. */
export const AdminLegalHoldSchema = z
  .object({
    id: z.uuid(),
    public_ref: z.string().openapi({ description: 'LH-nnn.' }),
    scope_kind: LegalHoldScopeSchema,
    scope_id: z.uuid(),
    status: LegalHoldStatusSchema,
    approval_expired: z.boolean().openapi({
      description:
        'A hold still `pending_approval` whose placement request expired undecided. It keeps ' +
        'protecting its subject (fail-safe) until a release is approved (coordinator, 20 Dec 2026).',
    }),
    reason: z.string(),
    reference: z.string().nullable(),
    requested_by: z.uuid(),
    approval_id: z.uuid().nullable().openapi({
      description: 'The placement request; once released, the release request.',
    }),
    placed_at: At,
    review_at: At,
    released_at: At.nullable(),
    released_by: z.uuid().nullable(),
    release_note: z.string().nullable(),
  })
  .strict()
  .openapi('AdminLegalHold');

export const AdminLegalHoldsSchema = cursorPage(AdminLegalHoldSchema)
  .strict()
  .openapi('AdminLegalHolds');

export const AdminLegalHoldParamsSchema = z.object({ id: z.uuid() });

/** `POST /privacy/legal-holds`: placement, sent for approval. */
export const AdminLegalHoldPlaceSchema = z
  .object({
    scope_kind: LegalHoldScopeSchema,
    scope_id: z.uuid(),
    reason: AdminReasonSchema.openapi({
      description:
        'Why the data must be kept (5–2000 characters): the hold’s reason and the request’s.',
    }),
    reference: boundedText({ min: 1, max: 200 }).optional().openapi({
      description: 'An outside reference (a case or order number); at most 200 characters.',
    }),
    review_at: z.iso
      .datetime({ offset: true })
      .openapi({ description: 'When the hold is reviewed; must be in the future (rule 27).' }),
    approver_id: z.uuid().optional(),
  })
  .strict()
  .openapi('AdminLegalHoldPlace');

/** `PATCH /privacy/legal-holds/{id}`: a release, sent for approval. */
export const AdminLegalHoldPatchSchema = z
  .object({
    release: z
      .object({
        note: AdminReasonSchema.openapi({
          description:
            'Why the hold ends (5–2000 characters): the release note and the request’s reason.',
        }),
      })
      .strict(),
    approver_id: z.uuid().optional(),
  })
  .strict()
  .openapi('AdminLegalHoldPatch');

/**
 * `POST /privacy/legal-holds/{id}/review-date` (P-1322, GAP-MOD16-52): a new review date for a live
 * hold, sent for approval.
 */
export const AdminLegalHoldReviewDateSchema = z
  .object({
    review_at: z.iso.datetime({ offset: true }).openapi({
      description: 'The new review date, in the future (rule 27).',
    }),
    reason: AdminReasonSchema.openapi({
      description: 'Why the date changes (5–2000 characters): the request’s reason.',
    }),
    approver_id: z.uuid().optional(),
  })
  .strict()
  .openapi('AdminLegalHoldReviewDate');
