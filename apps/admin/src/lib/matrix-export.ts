// The A05 matrix export (MOD-01-ADM-followup-matrix-export): "Export CSV" on the permission
// matrix asks `POST /matrix/exports` for a CSV of every permission against every live role.
// Rule 40, as the audit export: a reason and "Confirm it's you"; the file is an export job.

/** The matrix's module in `admin_exports.module` and in `GET /exports?module=`. */
export const MATRIX_MODULE = 'A05';

/** The request: CSV, the only format the API makes, and the trimmed reason. */
export const matrixExportBody = (reason: string) => ({
  format: 'csv' as const,
  reason: reason.trim(),
});
