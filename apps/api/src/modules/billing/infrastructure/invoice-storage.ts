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
  /** Reads `storage.download_url_seconds` for a receipt link (P-0993); the port's 300 s without it. */
  linkSeconds?: () => Promise<number>;
}

/** Admin-managed settings for the receipts bucket (P-0993, migration 0281). */
export interface InvoiceStorageSettings {
  /** Reads `vendors.r2.timeout_ms` on every call. */
  timeoutMs?: () => Promise<number>;
  linkSeconds?: () => Promise<number>;
}

/**
 * Null when `R2_BUCKET_INVOICES` is empty. Set, the `R2_*` credentials are required (a missing one
 * stops the start, named), and every logical bucket of this storage is the receipts bucket, so the
 * route can sign a link in that bucket and in no other.
 */
export const invoiceStorageFromEnv = (
  env: InvoiceStorageEnv,
  settings: InvoiceStorageSettings = {},
): InvoiceStorage | null => {
  if (!env.R2_BUCKET_INVOICES) return null;
  const r2 = r2ConfigFromEnv(env);
  const only = Object.fromEntries(BUCKETS.map((b) => [b, env.R2_BUCKET_INVOICES])) as Record<
    Bucket,
    string
  >;
  return {
    storage: createR2Storage({
      ...r2,
      buckets: only,
      ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
    }),
    bucket: 'exports',
    ...(settings.linkSeconds ? { linkSeconds: settings.linkSeconds } : {}),
  };
};
