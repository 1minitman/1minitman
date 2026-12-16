import {
  BUCKETS,
  createR2Storage,
  r2ConfigFromEnv,
  type Bucket,
  type ObjectStorage,
  type R2Env,
} from '../../../platform/storage';

// The receipt PDFs' bucket (MOD-10-API-05a, P-0510; GAP-MOD10-36). [TR §4.3] names five buckets
// and none keeps an object for the seven years a receipt is kept, so receipts have their own
// private bucket with no expiry (`<env>-invoice-documents`, the owner's, #500). It is optional:
// without it the PDF route answers 503 for a rendered receipt.

/** The settings the receipt storage reads, from the validated environment. */
export interface InvoiceStorageEnv extends R2Env {
  R2_BUCKET_INVOICES: string;
}

/** The storage port and the logical bucket the PDF route signs links in. */
export interface InvoiceStorage {
  storage: ObjectStorage;
  bucket: Bucket;
}

/**
 * Null when `R2_BUCKET_INVOICES` is empty. Set, the `R2_*` credentials are required (a missing one
 * stops the start, named), and every logical bucket of this storage is the receipts bucket, so the
 * route can sign a link in that bucket and in no other.
 */
export const invoiceStorageFromEnv = (env: InvoiceStorageEnv): InvoiceStorage | null => {
  if (!env.R2_BUCKET_INVOICES) return null;
  const r2 = r2ConfigFromEnv(env);
  const only = Object.fromEntries(BUCKETS.map((b) => [b, env.R2_BUCKET_INVOICES])) as Record<
    Bucket,
    string
  >;
  return { storage: createR2Storage({ ...r2, buckets: only }), bucket: 'exports' };
};
