import { z } from 'zod';
import { ACCOUNT_STATUSES } from './member-me';
import { AgeCheckSchema, APPEAL_STATUSES, RESTRICTION_KINDS, RESTRICTION_SCOPES } from './safety';
import { AccountStatusLegalSchema } from './member-setup';
import { boundedText } from './text';

// MOD-05-API-07 (P-0394, TRX-209): the member's own standing (H6, AS1) and their appeal (MOD-05
// plan §4.1, rule 19; TRX-005: suspended and banned accounts reach these routes in a limited
// session). The value lists (restriction kinds and scopes, appeal statuses) are `safety.ts`'s, which
// mirror the database ([SQL] restriction_kind_t, appeal_status_t, ck_restr_scope).

/**
 * What H6, AS1 and AS2 offer, from the account's state. `delete` (AS2, P-0801; GAP-MOD16-33):
 * `POST /v1/me/deletion`, open to active and restricted members only.
 */
export const ACCOUNT_STATUS_ACTIONS = ['appeal', 'export', 'help', 'sign_out', 'delete'] as const;

/** `appeals.text` (CHECK `char_length` 1–1500: code points, as `boundedText` counts). */
export const AppealTextSchema = boundedText({ min: 1, max: 1500, multiline: true });

export const AccountStandingSchema = z
  .object({
    status: z.enum(ACCOUNT_STATUSES),
    /** The live sanction, the most severe when several are live; null when none. */
    restriction: z
      .object({
        id: z.uuid(),
        kind: z.enum(RESTRICTION_KINDS),
        scope: z.array(z.enum(RESTRICTION_SCOPES)),
        /** Null for a permanent one. */
        ends_at: z.iso.datetime().nullable(),
        /** The member-facing text's i18n key (A25). */
        message_key: z.string().nullable(),
        /** `decision_reasons.category` of the sanction's reason. */
        reason_category: z.string().nullable(),
      })
      .nullable(),
    /** The member's appeal of that sanction, if any. */
    appeal: z.object({ public_ref: z.string(), status: z.enum(APPEAL_STATUSES) }).nullable(),
    can_appeal: z.boolean(),
    /** The last moment an appeal is accepted (`appeals.window_days` after the sanction). */
    appeal_until: z.iso.datetime().nullable(),
    /** The reply promise, in hours (`appeals.sla_hours`). */
    appeal_reply_hours: z.number().int().min(1),
    /** Paid days credited back when the latest sanction was lifted (AS1 "Cleared"); 0 when none. */
    credited_days: z.number().int().min(0),
    actions: z.array(z.enum(ACCOUNT_STATUS_ACTIONS)),
    // MOD-09-API-05 (P-0502, TRX-291; GAP-MOD09-02, GAP-MOD09-03): added, nothing changed above.
    /** The member's newest age check (rule 19), or null when none was ever asked for. */
    age_check: AgeCheckSchema.nullable(),
    /** Warnings not reversed, inside `appeals.window_days`, newest first: each may be appealed once. */
    warnings: z.array(
      z.object({
        id: z.uuid(),
        created_at: z.iso.datetime(),
        /** The member-facing text's i18n key (the reason's `member_message_key`). */
        message_key: z.string().nullable(),
        /**
         * P-1483 (TRX-1258; GAP-MOD09-103): the reason's own warning text (`member_warning_key`),
         * which reads as a warning rather than a limit; null when the reason has none (the app
         * then shows its general warning line). Optional for responses from before it.
         */
        member_warning_key: z.string().nullable().optional(),
        appeal: z.object({ public_ref: z.string(), status: z.enum(APPEAL_STATUSES) }).nullable(),
        can_appeal: z.boolean(),
        appeal_until: z.iso.datetime(),
      }),
    ),
    /**
     * The legal versions the member is asked to accept (MOD-16-API-01b; GAP-MOD16-02, TRX-037,
     * GAP-MOD16-22): read-only, it never locks or changes the account; `pending` is empty when
     * none is due. Accepting is `POST /v1/consents`.
     */
    // Null when the re-accept block could not be read just now; never an empty list in its place
    // (coordinator, 16 Dec 2026).
    legal: AccountStatusLegalSchema.nullable().describe(
      'The legal versions to accept; null when they could not be checked just now.',
    ),
  })
  .openapi('AccountStanding');

/**
 * An appeal names exactly one target (`ck_appeal_target`): a restriction, as before, or a warning
 * action (MOD-09-API-05, P-0502, GAP-MOD09-03). Evidence is optional: the member's own processed
 * `evidence` uploads, at most `appeals.evidence_max` (GAP-MOD04-27).
 */
export const AppealCreateSchema = z
  .object({
    restriction_id: z.uuid().optional(),
    moderation_action_id: z.uuid().optional(),
    text: AppealTextSchema,
    evidence_media_ids: z.array(z.uuid()).max(50).optional(),
  })
  .strict()
  .refine(
    (value) => (value.restriction_id === undefined) !== (value.moderation_action_id === undefined),
    {
      path: ['restriction_id'],
      message: 'Name exactly one of restriction_id and moderation_action_id',
      params: { field_code: 'required' },
    },
  )
  .openapi('AppealCreate');

export const AppealSchema = z
  .object({ public_ref: z.string(), status: z.enum(APPEAL_STATUSES) })
  .openapi('Appeal');
