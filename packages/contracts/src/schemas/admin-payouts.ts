import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, directedListQuerySchema } from './pagination';

// A23 payouts (P-0876; TRX-651; TRX-077; GAP-MOD10-04): a provider's payouts and fees, imported
// as a canonical CSV of `payouts` rows and listed for A23. The providers' own report layouts are
// GAP-MOD10-105; an admin converts a report into these columns for now.

/** The providers a payout comes from (`payment_provider_t`, without the legacy `stripe`). */
export const PAYOUT_PROVIDERS = ['flutterwave', 'app_store', 'google_play'] as const;
export const PAYOUT_STATUS_VALUES = [
  'pending',
  'in_transit',
  'paid',
  'failed',
  'cancelled',
] as const;
/** The CSV text's ceiling, inside the admin surface's 1 MiB body limit. */
export const PAYOUT_CSV_MAX_CHARS = 1_000_000;

const isoDate = z.iso.date();

export const AdminPayoutImportSchema = z
  .strictObject({
    provider: z.enum(PAYOUT_PROVIDERS),
    /** The file's name as the admin chose it, kept as `payouts.source_file`. */
    file_name: z.string().trim().min(1).max(200),
    /**
     * The canonical CSV: a header line `provider_payout_id,amount_usd_cents,fees_usd_cents,
     * currency,amount_minor,period_from,period_to,arrival_date,status`, then one payout a line.
     */
    csv: z.string().min(1).max(PAYOUT_CSV_MAX_CHARS),
    reason: AdminReasonSchema,
  })
  .openapi('AdminPayoutImport');

export const AdminPayoutImportResultSchema = z
  .object({
    provider: z.enum(PAYOUT_PROVIDERS),
    rows: z.number().int().nonnegative(),
    inserted: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
  })
  .openapi('AdminPayoutImportResult');

export const AdminPayoutSchema = z
  .object({
    id: z.uuid(),
    provider: z.enum(PAYOUT_PROVIDERS),
    provider_payout_id: z.string(),
    amount_usd_cents: z.number().int().nonnegative(),
    fees_usd_cents: z.number().int().nonnegative().nullable(),
    currency: z.string(),
    amount_minor: z.number().int().nonnegative().nullable(),
    period_from: isoDate,
    period_to: isoDate,
    arrival_date: isoDate.nullable(),
    status: z.enum(PAYOUT_STATUS_VALUES),
    source_file: z.string().nullable(),
    imported_at: z.iso.datetime(),
  })
  .openapi('AdminPayout');

export const AdminPayoutsQuerySchema = z
  .object({
    ...directedListQuerySchema(['imported_at:desc'], 'imported_at:desc').shape,
    provider: z.enum(PAYOUT_PROVIDERS).optional(),
    /** Payouts whose period overlaps [from, to]. */
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .openapi('AdminPayoutsQuery');

export const AdminPayoutPageSchema = cursorPage(AdminPayoutSchema).openapi('AdminPayoutPage');
