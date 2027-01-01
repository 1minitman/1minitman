import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, CursorQuerySchema } from './pagination';
import { boundedText } from './text';

/*
 * Account deletion and Keep (AS2–AS5), and A36 Deletions with "Erase now" (MOD-16-API-04; MOD-16
 * plan §4.1, rules 13–20 and 30; [ADM A36]; TRX-407; coordinator rulings of 16 Dec 2026). The
 * typed "DELETE" confirmation of AS3 is the client's own step and is not sent (ruling Q9). The
 * member's note is never logged or audited.
 */

/**
 * `account_deletions.reasons` CHECK [SQL], in its order (plan §4.4: the deletion-reason set): every
 * value a stored row may hold. `duplicate` is the console's (A30 duplicate erasure, source
 * `admin_duplicate`); members choose from `MEMBER_DELETION_REASONS`.
 */
export const DELETION_REASONS = [
  'cost',
  'met',
  'few',
  'break',
  'unsafe',
  'other',
  'duplicate',
] as const;
export type DeletionReason = (typeof DELETION_REASONS)[number];

/** AS2's reasons (plan §3 AS2): the CHECK set without the console's `duplicate`. */
export const MEMBER_DELETION_REASONS = [
  'cost',
  'met',
  'few',
  'break',
  'unsafe',
  'other',
] as const satisfies readonly DeletionReason[];
export type MemberDeletionReason = (typeof MEMBER_DELETION_REASONS)[number];

/** `deletion_status_t` [SQL]. */
export const DELETION_STATUSES = ['scheduled', 'cancelled', 'executed', 'failed'] as const;
export type DeletionStatus = (typeof DELETION_STATUSES)[number];

/** `account_deletions.source` CHECK [SQL]. */
export const DELETION_SOURCES = [
  'member',
  'admin_duplicate',
  'admin_erase',
  'privacy_request',
] as const;

/** `account_deletions.reason_note` CHECK: at most 500 characters. */
export const DELETION_NOTE_MAX = 500;

/** The grace before erasure: `requested_at` + 14 days, a database CHECK (plan rule 15). */
export const DELETION_GRACE_DAYS = 14;

export const DeletionReasonSchema = z.enum(DELETION_REASONS).openapi('DeletionReason');
export const MemberDeletionReasonSchema = z
  .enum(MEMBER_DELETION_REASONS)
  .openapi('MemberDeletionReason');
export const DeletionStatusSchema = z.enum(DELETION_STATUSES).openapi('DeletionStatus');

const At = z.iso.datetime();

/** `POST /v1/me/deletion` (AS2–AS3). */
export const DeletionRequestSchema = z
  .object({
    reasons: z
      .array(MemberDeletionReasonSchema)
      .max(MEMBER_DELETION_REASONS.length)
      .refine((reasons) => new Set(reasons).size === reasons.length, {
        message: 'Each reason once',
      })
      .default([]),
    reason_note: boundedText({ max: DELETION_NOTE_MAX, multiline: true }).nullable().optional(),
    story_opt_in: z.boolean().default(false),
  })
  .strict()
  .openapi('DeletionRequest', {
    description:
      'AS2 reasons (the member set: `duplicate` is the console’s), an optional note and the ' +
      'story opt-in. The typed confirmation of AS3 is checked by the client and not sent.',
  });

export const DeletionScheduledSchema = z
  .object({
    scheduled_for: At.openapi({
      description: 'When erasure runs: the request time + 14 days. Keep before then cancels it.',
    }),
  })
  .strict()
  .openapi('DeletionScheduled');

// ---- A36 Deletions (admin) ------------------------------------------------------------------

export const AdminPrivacyDeletionsQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    status: DeletionStatusSchema.optional(),
  })
  .openapi('AdminPrivacyDeletionsQuery');

/** One `account_deletions` row as A36 lists it, with the member's hold state. */
export const AdminDeletionItemSchema = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    status: DeletionStatusSchema,
    source: z.enum(DELETION_SOURCES),
    requested_at: At,
    scheduled_for: At,
    reminder_sent_at: At.nullable(),
    cancelled_at: At.nullable(),
    executed_at: At.nullable(),
    store_cancel_warned: z.boolean(),
    web_billing_cancelled_at: At.nullable(),
    objects_pending: z
      .number()
      .int()
      .min(0)
      .openapi({
        description:
          'The member’s storage objects still waiting to be deleted (P-1406): rows erased, object ' +
          'deletes pending until `retention.purge` retries them. An executed deletion is complete ' +
          'only at 0. Read live.',
      }),
    has_legal_hold: z.boolean().openapi({
      description:
        '`has_legal_hold(user)`: a live hold, or one waiting for approval, covers the member.',
    }),
    legal_hold_ref: z
      .string()
      .nullable()
      .optional()
      .openapi({
        description:
          'The covering hold’s LH reference (null when none). Only for an admin who also holds ' +
          '`privacy.legal_holds`; absent otherwise.',
      }),
  })
  .strict()
  .openapi('AdminDeletionItem');

export const AdminPrivacyDeletionsSchema = cursorPage(AdminDeletionItemSchema)
  .strict()
  .openapi('AdminPrivacyDeletions');

export const AdminDeletionUserParamsSchema = z.object({ user_id: z.uuid() });

/** `POST /privacy/deletions/{user_id}/erase-now`: the reason, and optionally the approver. */
export const AdminEraseNowSchema = z
  .object({ reason: AdminReasonSchema, approver_id: z.uuid().optional() })
  .strict()
  .openapi('AdminEraseNow');
