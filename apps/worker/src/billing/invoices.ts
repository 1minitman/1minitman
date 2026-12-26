import { createHash } from 'node:crypto';
import { withWorkerTx, type Database } from '@1minitman/db';
import { putObject, type ObjectTarget } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { chargeLine, renderInvoicePdf } from './invoice-pdf';

// `invoices.render` (MOD-10-WRK-02, P-0526; GAP-MOD10-05 as accepted by TRX-058 and TRX-080;
// TRX-313). Every 5 minutes (`*/5 * * * *`, migration 0113), in two separate steps
// (coordinator, 15 Dec 2026):
// 1. Number. Each charge that was taken (a purchase, renewal, upgrade or trial conversion that
//    succeeded, even if refunded or disputed since) and has no invoice gets one, in its own
//    committed transaction: `invoice_counter` is locked, the next number is written into the
//    new `invoices` row and the counter moves on. A rolled-back transaction burns no number, and
//    a number once committed is never released or reused, whatever happens to its PDF.
//    The number's format is the owner's and the accountant's (GAP-MOD10-88): until it is set,
//    numbering is a placeholder in the table's own pattern (`1MM-YYYY-Rnnnnn`, the year of
//    issue, no yearly reset) and is OFF in production, where no number is issued.
// 2. Render. Each invoice without a PDF is rendered (`invoice-pdf.ts`) and stored in the invoice
//    documents bucket (`R2_BUCKET_INVOICES`, P-0515) at `invoices/<year>/<invoice id>.pdf`, and
//    `pdf_storage_key` is set. A failed render or upload leaves the key empty, so the next run
//    tries the same invoice again under the same number. Without the bucket nothing is rendered
//    (the API answers a receipt link with 409 meanwhile, P-0510).
//    P-1083 (TRX-859): the PDF is rendered in the member's locale and time zone as they are at
//    render time (labels from `invoice.*`, a medium date, the brand money format). An invoice is a
//    fixed document, rendered once at issue, so it keeps its single `pdf_storage_key`: a later
//    change of language does not re-render it, and there is no copy per locale.

/** Charges and invoices handled per step and run. */
export const INVOICE_BATCH = 100;

/** The kinds of transaction that take money, so give a receipt. */
export const CHARGE_KINDS = ['purchase', 'renewal', 'upgrade', 'trial_conversion'] as const;
/** The statuses of a charge that was taken (a later refund or dispute does not undo the receipt). */
export const TAKEN_STATUSES = ['succeeded', 'refunded', 'partially_refunded', 'disputed'] as const;

/** The placeholder number (GAP-MOD10-88): the table's pattern, the year of issue, 5+ digits. */
export const placeholderNumber = (issuedAt: Date, n: number): string =>
  `1MM-${issuedAt.getUTCFullYear()}-R${String(n).padStart(5, '0')}`;

/**
 * The stored line of a charge (`invoices.line_description`): the product and the kind of charge,
 * in English from the `invoice.*` keys. The PDF prints the same line in the member's locale.
 */
export const lineDescription = (productCode: string, kind: string): string =>
  chargeLine(productCode, kind);

/** Where an invoice's PDF is stored in the invoice documents bucket. */
export const invoiceKey = (invoiceId: string, issuedAt: Date): string =>
  `invoices/${issuedAt.getUTCFullYear()}/${invoiceId}.pdf`;

export type InvoiceStorage = { ok: true; target: ObjectTarget } | { ok: false; missing: string[] };

export interface InvoicesOutcome {
  numbered: number;
  rendered: number;
  failed: number;
  /** Numbering is off (production, GAP-MOD10-88). */
  numberingOff: boolean;
  /** The bucket is not configured: nothing rendered. */
  storageMissing: boolean;
}

const pgList = (values: readonly string[]) => `{${values.join(',')}}`;

/** Step 1 for one charge: true when this call issued its invoice. */
const numberOne = async (database: Database, transactionId: string, now: Date): Promise<boolean> =>
  withWorkerTx(database, async (tx) => {
    // The counter's row lock orders every numbering transaction, so the check below cannot race.
    const [counter] = await tx.execute<{ next_number: string }>(sql`
      SELECT next_number::text AS next_number FROM invoice_counter WHERE id FOR UPDATE`);
    if (!counter) throw new Error('invoice_counter has no row');
    const [charge] = await tx.execute<{
      user_id: string;
      product: string;
      kind: string;
      amount: number;
      credit: number;
      provider: string;
    }>(sql`
      SELECT t.user_id::text AS user_id, p.code AS product, t.kind::text AS kind,
             t.amount_usd_cents::int AS amount, t.proration_credit_usd_cents::int AS credit,
             t.provider::text AS provider
        FROM transactions t JOIN products p ON p.id = t.product_id
       WHERE t.id = ${transactionId}::uuid
         AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.transaction_id = t.id)`);
    if (!charge) return false;
    const n = Number(counter.next_number);
    await tx.execute(sql`
      INSERT INTO invoices (user_id, transaction_id, number, line_description, subtotal_usd_cents,
                            credit_usd_cents, total_usd_cents, billed_via, issued_at)
      VALUES (${charge.user_id}::uuid, ${transactionId}::uuid, ${placeholderNumber(now, n)},
              ${lineDescription(charge.product, charge.kind)}, ${charge.amount + charge.credit},
              ${charge.credit}, ${charge.amount}, ${charge.provider}::payment_provider_t,
              ${now.toISOString()}::timestamptz)`);
    await tx.execute(sql`UPDATE invoice_counter SET next_number = next_number + 1 WHERE id`);
    return true;
  });

type InvoiceRow = {
  id: string;
  number: string;
  issued_at: string;
  seller_name: string;
  seller_reg_no: string;
  seller_address: string;
  line_description: string;
  subtotal: number;
  credit: number;
  total: number;
  billed_via: string;
  product: string | null;
  kind: string | null;
  locale: string;
  tz: string;
};

/** Step 2 for one invoice. */
const renderOne = async (
  database: Database,
  target: ObjectTarget,
  row: InvoiceRow,
  signal?: AbortSignal,
): Promise<void> => {
  const issuedAt = new Date(row.issued_at);
  const bytes = renderInvoicePdf({
    number: row.number,
    issuedAt,
    sellerName: row.seller_name,
    sellerRegNo: row.seller_reg_no,
    sellerAddress: row.seller_address,
    lineDescription: row.line_description,
    subtotalUsdCents: row.subtotal,
    creditUsdCents: row.credit,
    totalUsdCents: row.total,
    billedVia: row.billed_via,
    productCode: row.product,
    kind: row.kind,
    locale: row.locale,
    timeZone: row.tz,
  });
  const key = invoiceKey(row.id, issuedAt);
  await putObject(
    target,
    key,
    {
      file: new Blob([bytes]),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentType: 'application/pdf',
    },
    signal ? { signal } : {},
  );
  await database.sql`
    UPDATE invoices SET pdf_storage_key = ${key}
     WHERE id = ${row.id}::uuid AND pdf_storage_key IS NULL`;
};

export const runInvoices = async (
  deps: {
    database: Database;
    storage: InvoiceStorage;
    /** False in production until the number format is set (GAP-MOD10-88). */
    numbering: boolean;
    /** A render that failed: logged by name only. */
    onRenderFailed?(invoiceId: string, error: unknown): void;
  },
  {
    now: clock = () => new Date(),
    signal,
    onlyUsers,
  }: {
    now?: () => Date;
    signal?: AbortSignal;
    /** Tests only: consider these members' charges and invoices and no others. */
    onlyUsers?: readonly string[];
  } = {},
): Promise<InvoicesOutcome> => {
  const { database } = deps;
  const members = onlyUsers ? pgList(onlyUsers) : null;
  const outcome: InvoicesOutcome = {
    numbered: 0,
    rendered: 0,
    failed: 0,
    numberingOff: !deps.numbering,
    storageMissing: !deps.storage.ok,
  };

  if (deps.numbering) {
    const charges = await database.sql<{ id: string }[]>`
      SELECT t.id::text AS id FROM transactions t
       WHERE t.kind::text = ANY(${pgList(CHARGE_KINDS)}::text[])
         AND t.status::text = ANY(${pgList(TAKEN_STATUSES)}::text[])
         AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.transaction_id = t.id)
         AND (${members}::uuid[] IS NULL OR t.user_id = ANY(${members}::uuid[]))
       ORDER BY t.occurred_at, t.id LIMIT ${INVOICE_BATCH}`;
    for (const { id } of charges) {
      if (signal?.aborted) return outcome;
      if (await numberOne(database, id, clock())) outcome.numbered += 1;
    }
  }

  if (!deps.storage.ok) return outcome;
  const due = await database.sql<InvoiceRow[]>`
    SELECT i.id::text AS id, i.number, i.issued_at::text AS issued_at, i.seller_name,
           i.seller_reg_no, i.seller_address, i.line_description,
           i.subtotal_usd_cents::int AS subtotal, i.credit_usd_cents::int AS credit,
           i.total_usd_cents::int AS total, i.billed_via::text AS billed_via,
           p.code AS product, t.kind::text AS kind, u.locale::text AS locale,
           coalesce(pf.timezone, 'Africa/Lagos') AS tz
      FROM invoices i
      JOIN users u ON u.id = i.user_id
      LEFT JOIN profiles pf ON pf.user_id = i.user_id
      LEFT JOIN transactions t ON t.id = i.transaction_id
      LEFT JOIN products p ON p.id = t.product_id
     WHERE i.pdf_storage_key IS NULL
       AND (${members}::uuid[] IS NULL OR i.user_id = ANY(${members}::uuid[]))
     ORDER BY i.issued_at, i.id LIMIT ${INVOICE_BATCH}`;
  for (const row of due) {
    if (signal?.aborted) return outcome;
    try {
      await renderOne(database, deps.storage.target, row, signal);
      outcome.rendered += 1;
    } catch (error) {
      outcome.failed += 1;
      deps.onRenderFailed?.(row.id, error);
    }
  }
  return outcome;
};
