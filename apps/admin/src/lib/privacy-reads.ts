import type {
  AdminConsentAggregateSchema,
  AdminConsentHistoryItemSchema,
  AdminDataExportSchema,
  AdminPrivacyBiometricsSchema,
  AdminPrivacyConsentsSchema,
  AdminPrivacyRetentionSchema,
  DataExportStatus,
} from '@1minitman/contracts';
import type { StatusForm, StatusTone } from '@1minitman/ui-web';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import type { PrivacySearch } from './legal-holds';

// A36's read tabs (P-1450, TRX-1225; [ADM A36]; MOD-16 plan §3.2): Exports, Consents, Retention
// and Biometrics, each on its `GET /admin/v1/privacy/*` read under `privacy.requests`. Read only:
// an export's "Retry build" and the regulator consent export (GAP-MOD16-30, the owner's) are not
// here. Counts and dates only on Retention and Biometrics (rule 25).

export type AdminExport = z.infer<typeof AdminDataExportSchema>;
export type ConsentAggregate = z.infer<typeof AdminConsentAggregateSchema>;
export type ConsentHistoryItem = z.infer<typeof AdminConsentHistoryItemSchema>;
export type PrivacyConsents = z.infer<typeof AdminPrivacyConsentsSchema>;
export type PrivacyRetention = z.infer<typeof AdminPrivacyRetentionSchema>;
export type PrivacyBiometrics = z.infer<typeof AdminPrivacyBiometricsSchema>;

/** The Exports query: the URL's status filter and the cursor. */
export const exportsQueryOf = (search: PrivacySearch, cursor: string | undefined) => ({
  ...(search.export_status ? { status: search.export_status } : {}),
  ...(cursor ? { cursor } : {}),
});

/**
 * The Consents query: the URL's kind filter; the member id only from the page (never the URL,
 * as on Legal holds) and only when it is a UUID; the history cursor.
 */
export const consentsQueryOf = (
  search: PrivacySearch,
  userId: string | undefined,
  cursor: string | undefined,
) => ({
  ...(search.consent_kind ? { kind: search.consent_kind } : {}),
  ...(userId ? { user_id: userId.trim().toLowerCase() } : {}),
  ...(userId && cursor ? { cursor } : {}),
});

const EXPORT_BADGE: Record<DataExportStatus, { tone: StatusTone; form: StatusForm }> = {
  requested: { tone: 'neutral', form: 'dashed' },
  building: { tone: 'info', form: 'outline' },
  held: { tone: 'warning', form: 'outline' },
  ready: { tone: 'success', form: 'outline' },
  expired: { tone: 'neutral', form: 'soft' },
  failed: { tone: 'error', form: 'outline' },
};

/** One export status in words, with its badge. */
export const exportBadge = (status: DataExportStatus) => ({
  ...EXPORT_BADGE[status],
  label: t(`admin.privacy.export_status_${status}` as MessageKey),
});

/**
 * "812 B", "4.2 KB", "13.0 MB": a size in bytes, 1,024 to the step, one decimal past bytes. The
 * API sends the size as digits (a bigint); a display needs no more precision than a number has.
 */
export const formatBytes = (bytes: string | number) => {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = Number(bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
};
