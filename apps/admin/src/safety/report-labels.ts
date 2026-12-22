import { t, type MessageKey } from '../lib/i18n';

/** A report's status in words (`report_status_t`). */
export const reportStatusLabel = (status: string) =>
  t(`admin.reports.status_${status}` as MessageKey);
