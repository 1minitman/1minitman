import type { AdminExportSchema } from '@1minitman/contracts';
import type { StatusForm, StatusTone } from '@1minitman/ui-web';
import type { z } from 'zod';
import type { AuditFilters } from './audit';
import { t, type MessageKey } from './i18n';
import { problemOf } from './problem';
import { LIMITS } from './rbac';

// The A07 export (MOD-01-ADM-05b): the form's rules, the request body and an export's state in
// words. Rule 40: a reason and "Confirm it's you"; at most one year; CSV or JSON lines; the file
// always carries the hashes, so there is nothing to switch off.

export type AdminExport = z.infer<typeof AdminExportSchema>;
export type ExportFormat = 'csv' | 'jsonl';
export const EXPORT_FORMATS = ['csv', 'jsonl'] as const satisfies readonly ExportFormat[];
/** The audit log's module in `admin_exports.module` and in `GET /exports?module=`. */
export const AUDIT_MODULE = 'A07';

export interface ExportDraft {
  /** Calendar days (`YYYY-MM-DD`) in the admin's own zone; the export covers both whole days. */
  from: string;
  to: string;
  format: ExportFormat;
  reason: string;
}

export type ExportField = 'from' | 'to' | 'reason';

/** One calendar year after a day: "2026-02-03" → "2027-02-03" (29 Feb → 1 Mar). */
const yearAfter = (day: string) => {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  const next = new Date(Date.UTC(y + 1, m - 1, d));
  return next.toISOString().slice(0, 10);
};

/**
 * What stops the form, by field: both days needed, the end on or after the start, at most one
 * year (the API's own rule, [ADM A07] "max 1 year per export"), and a reason of 5 to 2,000
 * characters.
 */
export const exportErrors = (draft: ExportDraft): Partial<Record<ExportField, MessageKey>> => {
  const errors: Partial<Record<ExportField, MessageKey>> = {};
  if (draft.from === '') errors.from = 'admin.audit_export.from_required';
  if (draft.to === '') errors.to = 'admin.audit_export.to_required';
  else if (draft.from !== '' && draft.to < draft.from) errors.to = 'admin.audit_export.to_before';
  else if (draft.from !== '' && draft.to >= yearAfter(draft.from)) {
    errors.to = 'admin.audit_export.too_long';
  }
  const reason = exportReasonError(draft.reason);
  if (reason) errors.reason = reason;
  return errors;
};

/** What is wrong with an export's reason, if anything: every export asks 5 to 2,000 characters. */
export const exportReasonError = (text: string): MessageKey | undefined => {
  const reason = [...text.trim()].length;
  if (reason === 0) return 'admin.audit_export.reason_required';
  if (reason < LIMITS.reason.min) return 'admin.audit_export.reason_too_short';
  if (reason > LIMITS.reason.max) return 'admin.audit_export.reason_too_long';
  return undefined;
};

/** The request: the two days as instants in the admin's zone, the list's filters, the reason. */
export const exportBody = (
  draft: ExportDraft,
  range: { from: Date; to: Date },
  filters: AuditFilters,
) => ({
  from: range.from.toISOString(),
  to: range.to.toISOString(),
  filters,
  format: draft.format,
  reason: draft.reason.trim(),
});

/** An export's state as a badge: words always, a signal colour where it needs attention. */
export const exportBadge = (
  status: AdminExport['status'],
): { label: string; tone?: StatusTone; form?: StatusForm } => {
  const label = t(`admin.audit_export.status_${status}`);
  if (status === 'ready') return { label, tone: 'success' };
  if (status === 'failed') return { label, tone: 'error' };
  if (status === 'expired') return { label, form: 'dashed' };
  return { label, tone: 'info' };
};

/** Still being made: the list is read again until it is not. */
export const isBuilding = (item: Pick<AdminExport, 'status'>) =>
  item.status === 'queued' || item.status === 'building';

/** "5 MB", "812 KB", "940 bytes". */
export const sizeText = (bytes: string | null) => {
  if (bytes === null) return undefined;
  const value = Number(bytes);
  const format = (number: number, unit: MessageKey) =>
    t(unit, { size: new Intl.NumberFormat('en-GB', { maximumFractionDigits: 1 }).format(number) });
  if (value >= 1_000_000) return format(value / 1_000_000, 'admin.audit_export.size_mb');
  if (value >= 1_000) return format(value / 1_000, 'admin.audit_export.size_kb');
  return format(value, 'admin.audit_export.size_bytes');
};

/** "30,118 rows". */
export const rowsText = (count: string | null) =>
  count === null
    ? undefined
    : t('admin.audit_export.rows', { count: new Intl.NumberFormat('en-GB').format(Number(count)) });

/** The words for a refused export or download. */
export const exportRefusal = (failure: unknown): MessageKey | undefined => {
  const problem = problemOf(failure);
  if (problem.status === 422 && problem.errors.some((error) => error.path === 'to')) {
    return 'admin.audit_export.too_long';
  }
  if (problem.reason === 'expired' || problem.status === 410)
    return 'admin.audit_export.link_expired';
  if (problem.reason === 'illegal_state') return 'admin.audit_export.not_ready';
  return undefined;
};
