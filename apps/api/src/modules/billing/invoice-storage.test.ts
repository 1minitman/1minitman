import { describe, expect, test } from 'bun:test';
import { BUCKETS } from '../../platform/storage';
import { invoiceStorageFromEnv, type InvoiceStorageEnv } from './infrastructure/invoice-storage';

// GAP-MOD10-36 (P-0510): receipts live in their own bucket. Signing only: no request is made.

const env: InvoiceStorageEnv = {
  R2_ACCOUNT_ID: 'example-account',
  R2_ENDPOINT: '',
  R2_ACCESS_KEY_ID: 'key-id-value',
  R2_SECRET_ACCESS_KEY: 'secret-value',
  R2_BUCKET_QUARANTINE: 'media-quarantine',
  R2_BUCKET_ORIGINALS: 'media-originals',
  R2_BUCKET_VARIANTS: 'media-variants',
  R2_BUCKET_EXPORTS: 'exports',
  R2_BUCKET_BACKUPS: 'backups',
  R2_BUCKET_INVOICES: 'staging-invoice-documents',
};

describe('invoiceStorageFromEnv (GAP-MOD10-36)', () => {
  test('no receipts bucket: no storage, so the PDF route answers 503', () => {
    expect(invoiceStorageFromEnv({ ...env, R2_BUCKET_INVOICES: '' })).toBeNull();
  });

  test('a link is signed in the receipts bucket, never in another, for 300 seconds', () => {
    const found = invoiceStorageFromEnv(env)!;
    for (const bucket of [found.bucket, ...BUCKETS]) {
      const link = found.storage.presignDownload(
        { bucket, key: 'invoices/2026/r1.pdf' },
        { responseContentType: 'application/pdf' },
      );
      const url = new URL(link.url);
      expect(url.pathname).toBe('/staging-invoice-documents/invoices/2026/r1.pdf');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    }
  });

  test('the bucket set without credentials stops the start, naming them', () => {
    expect(() =>
      invoiceStorageFromEnv({ ...env, R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '' }),
    ).toThrow(/R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY/);
  });
});
