import { z } from '@hono/zod-openapi';
import { cursorPage, CursorQuerySchema } from './pagination';
import { AppLocaleSchema, TimestampSchema } from './primitives';

// Consent receipts (MOD-16-API-06, P-0706; TRX-484; MOD-16 plan rule 24; [WEB W03, §3.10, §5.10];
// GAP-MOD16-04, TRX-021, TRX-026). The website's cookie banner records each choice; the receipt
// never holds an IP or a user agent. Global Privacy Control (`gpc`, or the `Sec-GPC: 1` header)
// keeps marketing off.

/** A cookie policy version as `consent_receipts.policy_version` takes it (`n.n` or `n.n.n`). */
export const CookiePolicyVersionSchema = z
  .string()
  .regex(/^[0-9]{1,5}\.[0-9]{1,5}(\.[0-9]{1,5})?$/);

export const ConsentChoicesSchema = z
  .strictObject({ analytics: z.boolean(), marketing: z.boolean() })
  .openapi('ConsentChoices');

/** `POST /public/v1/consent-receipts` (W03). */
export const ConsentReceiptCreateSchema = z
  .strictObject({
    receipt_id: z.uuid().openapi({
      description: 'Made by the website and kept in the `mm_consent` cookie; one per choice.',
    }),
    choices: ConsentChoicesSchema,
    policy_version: CookiePolicyVersionSchema.openapi({
      description: 'A version a published cookie policy has had.',
    }),
    gpc: z.boolean().default(false),
    locale: AppLocaleSchema,
  })
  .openapi('ConsentReceiptCreate');

/** `GET /admin/v1/consent-receipts`: newest first. */
export const AdminConsentReceiptsQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    receipt_id: z.uuid().optional().openapi({
      description:
        'P-1494 (TRX-1269): one receipt by its exact id, as a visitor quotes it from the `mm_consent` cookie; a page of 0 or 1 rows. The other filters still apply.',
    }),
    policy_version: CookiePolicyVersionSchema.optional(),
    gpc: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    locale: AppLocaleSchema.optional(),
    from: TimestampSchema.optional().openapi({ description: 'Receipts at or after this time.' }),
    to: TimestampSchema.optional().openapi({ description: 'Receipts before this time.' }),
  })
  .openapi('AdminConsentReceiptsQuery');

export const AdminConsentReceiptSchema = z
  .strictObject({
    receipt_id: z.uuid(),
    choices: ConsentChoicesSchema,
    policy_version: z.string(),
    gpc: z.boolean(),
    locale: AppLocaleSchema,
    created_at: TimestampSchema,
  })
  .openapi('AdminConsentReceipt');

export const AdminConsentReceiptsSchema =
  cursorPage(AdminConsentReceiptSchema).openapi('AdminConsentReceipts');
