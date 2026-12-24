import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';

// A34 installs import (MOD-18-API-07, P-0980, TRX-755; GAP-MOD18-04, the manual half settled by
// TRX-026; coordinator, 24 Dec 2026): store-reported installs per day, platform and country, typed
// in by an admin until the store-report job has its keys.

/** The canonical CSV's columns, in this order, after a header naming them. */
export const INSTALLS_CSV_COLUMNS = ['day', 'platform', 'country', 'installs', 'campaign'] as const;

/** The body's own cap; the rows are capped by `analytics.installs_import_max_rows`. */
export const INSTALLS_CSV_MAX_CHARS = 1_000_000;

export const AdminInstallsImportSchema = z
  .strictObject({
    /** The file's name as the admin chose it, kept in the audit row. */
    file_name: z.string().trim().min(1).max(200),
    /** The canonical CSV: `day,platform,country,installs,campaign`, then one row a line. */
    csv: z.string().min(1).max(INSTALLS_CSV_MAX_CHARS),
    reason: AdminReasonSchema,
  })
  .openapi('AdminInstallsImport');

export const AdminInstallsImportResultSchema = z
  .object({
    rows: z.number().int().nonnegative(),
    inserted: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
  })
  .openapi('AdminInstallsImportResult');

export type AdminInstallsImport = z.infer<typeof AdminInstallsImportSchema>;
export type AdminInstallsImportResult = z.infer<typeof AdminInstallsImportResultSchema>;
