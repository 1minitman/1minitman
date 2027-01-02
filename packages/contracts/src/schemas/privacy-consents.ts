import { z } from '@hono/zod-openapi';
import { cursorPage, CursorQuerySchema } from './pagination';

/*
 * The consent ledger read side and sensitive-data withdrawal (MOD-16-API-02; MOD-16 plan §4.1,
 * rules 9 and 10; [ADM A36] Consents; TRX-377). `consent_records` is append-only: a change of mind
 * is a new row. Sensitive answers (genotype, faith) are never part of any answer here: these
 * schemas carry the consent state and its dates only (coordinator, 15 Dec 2026).
 */

/** `consent_kind_t` [SQL], in the enum's order (MOD-16 plan §4.4). */
export const CONSENT_RECORD_KINDS = [
  'age_18',
  'terms',
  'privacy',
  'guidelines',
  'biometric',
  'genotype',
  'faith',
  'marketing',
  'research',
  'location',
  'push',
  'analytics',
  'cross_border_safety',
  'trusted_contact',
] as const;
export type ConsentRecordKind = (typeof CONSENT_RECORD_KINDS)[number];

/** `consent_action_t` [SQL]. */
export const CONSENT_ACTIONS = ['granted', 'withdrawn'] as const;

/**
 * The special-category kinds LG6 switches ([CN legal-rules]; `option_sets.needs_consent`): their
 * answers are erased within 30 days of withdrawal (rule 10, `sensitive.erase`).
 */
export const SENSITIVE_CONSENT_KINDS = ['genotype', 'faith'] as const;
export type SensitiveConsentKind = (typeof SENSITIVE_CONSENT_KINDS)[number];

export const ConsentRecordKindSchema = z.enum(CONSENT_RECORD_KINDS).openapi('ConsentRecordKind');
export const ConsentActionSchema = z.enum(CONSENT_ACTIONS).openapi('ConsentAction');

const At = z.iso.datetime();

const ConsentDocumentSchema = z
  .object({ kind: z.string(), version: z.string(), locale: z.string() })
  .strict()
  .nullable()
  .openapi({ description: 'The legal document the consent names, when it names one.' });

const EraseBy = At.nullable().openapi({
  description:
    'Genotype and faith only: while an `erase_sensitive` request opened by a withdrawal is open, ' +
    'the date by which `sensitive.erase` erases the answers given before it (its `due_at`, from ' +
    '`privacy.sla_days.erase_sensitive`); otherwise null.',
});

/** A member's current state of one kind: the newest `consent_records` row (`v_current_consents`). */
export const CurrentConsentSchema = z
  .object({
    kind: ConsentRecordKindSchema,
    action: ConsentActionSchema,
    version: z.string(),
    document: ConsentDocumentSchema,
    created_at: At,
    erase_by: EraseBy,
  })
  .strict()
  .openapi('CurrentConsent');

/** One `consent_records` row as the member reads it (no address or user agent). */
export const ConsentHistoryItemSchema = z
  .object({
    id: z.uuid(),
    kind: ConsentRecordKindSchema,
    action: ConsentActionSchema,
    version: z.string(),
    document: ConsentDocumentSchema,
    screen_code: z.string(),
    created_at: At,
  })
  .strict()
  .openapi('ConsentHistoryItem');

export const MyConsentsQuerySchema = CursorQuerySchema;

/**
 * `GET /v1/me/consents` (LG6 consent history): the current state per kind, and one page of the
 * history, newest first.
 */
export const MyConsentsSchema = z
  .object({
    current: z.array(CurrentConsentSchema),
    ...cursorPage(ConsentHistoryItemSchema).shape,
  })
  .strict()
  .openapi('MyConsents');

export const SensitiveConsentsRequestSchema = z
  .object({
    genotype: z.boolean().optional(),
    faith: z.boolean().optional(),
  })
  .strict()
  .refine((body) => body.genotype !== undefined || body.faith !== undefined, {
    message: 'Name genotype, faith or both',
  })
  .openapi('SensitiveConsentsRequest', {
    description:
      'LG6 switches: `true` grants the consent, `false` withdraws it. A switch already in the ' +
      'state asked writes nothing. Answers are never sent here.',
  });

export const SensitiveConsentStateSchema = z
  .object({
    granted: z.boolean().openapi({ description: 'The newest row of the kind is a grant.' }),
    erase_by: EraseBy,
  })
  .strict()
  .openapi('SensitiveConsentState');

export const SensitiveConsentsSchema = z
  .object({ genotype: SensitiveConsentStateSchema, faith: SensitiveConsentStateSchema })
  .strict()
  .openapi('SensitiveConsents');

/** `PUT /v1/me/privacy/marketing` (P-1485, GAP-MOD16-73): LG6's marketing switch. */
export const MarketingConsentRequestSchema = z
  .object({
    marketing: z
      .boolean()
      .openapi({ description: '`true` grants the marketing consent, `false` withdraws it.' }),
  })
  .strict()
  .openapi('MarketingConsentRequest', {
    description: 'LG6 marketing switch. A switch already in the state asked writes nothing.',
  });

export const MarketingConsentSchema = z
  .object({
    granted: z.boolean().openapi({ description: 'The newest `marketing` row is a grant.' }),
  })
  .strict()
  .openapi('MarketingConsent');

// ---- A36 Consents (admin) -------------------------------------------------------------------

export const AdminPrivacyConsentsQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    user_id: z.uuid().optional().openapi({
      description: 'One member: their current state per kind and their history (paged).',
    }),
    kind: ConsentRecordKindSchema.optional(),
  })
  .openapi('AdminPrivacyConsentsQuery');

/** One `consent_records` row as A36 shows it: address and user agent masked as in Member 360. */
export const AdminConsentHistoryItemSchema = z
  .object({
    id: z.uuid(),
    kind: ConsentRecordKindSchema,
    action: ConsentActionSchema,
    version: z.string(),
    document: ConsentDocumentSchema,
    screen_code: z.string(),
    ip: z.string().nullable(),
    user_agent: z.string().nullable(),
    created_at: At,
  })
  .strict()
  .openapi('AdminConsentHistoryItem');

export const AdminConsentAggregateSchema = z
  .object({
    kind: ConsentRecordKindSchema,
    version: z.string(),
    action: ConsentActionSchema,
    members: z.number().int().nonnegative(),
  })
  .strict()
  .openapi('AdminConsentAggregate');

export const AdminPrivacyConsentsSchema = z
  .object({
    aggregates: z.array(AdminConsentAggregateSchema).openapi({
      description:
        'Members by their current state (`v_current_consents`), per kind, version and action; ' +
        'of the `kind` asked when given. Counts only.',
    }),
    member: z
      .object({
        user_id: z.uuid(),
        current: z.array(CurrentConsentSchema),
        history: cursorPage(AdminConsentHistoryItemSchema),
      })
      .strict()
      .nullable()
      .openapi({ description: 'With `user_id` only; the history follows `limit` and `cursor`.' }),
  })
  .strict()
  .openapi('AdminPrivacyConsents');
