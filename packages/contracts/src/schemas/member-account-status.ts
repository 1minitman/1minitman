import { z } from 'zod';
import { ACCOUNT_STATUSES } from './member-me';
import { APPEAL_STATUSES, RESTRICTION_KINDS, RESTRICTION_SCOPES } from './safety';
import { boundedText } from './text';

// MOD-05-API-07 (P-0394, TRX-209): the member's own standing (H6, AS1) and their appeal (MOD-05
// plan §4.1, rule 19; TRX-005: suspended and banned accounts reach these routes in a limited
// session). Value lists mirror the database ([SQL] restriction_kind_t, appeal_status_t, ck_restr_scope).

// The same lists as MOD-09's member contracts (schemas/safety.ts, P-0481): one definition,
// re-exported here so this file's names stay as they were (P-0502, agreed with MOD-05-API-07).
export { APPEAL_STATUSES, RESTRICTION_KINDS, RESTRICTION_SCOPES };
/** What H6 and AS1 offer, from the account's state. */
export const ACCOUNT_STATUS_ACTIONS = ['appeal', 'export', 'help', 'sign_out'] as const;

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
  })
  .openapi('AccountStanding');

export const AppealCreateSchema = z
  .object({ restriction_id: z.uuid(), text: AppealTextSchema })
  .strict()
  .openapi('AppealCreate');

export const AppealSchema = z
  .object({ public_ref: z.string(), status: z.enum(APPEAL_STATUSES) })
  .openapi('Appeal');
