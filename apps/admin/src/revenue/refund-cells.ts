import { shortId } from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';
import type { AdminRefund } from '../lib/refunds';

// A20's shared words (P-0890): who asked for a refund, and its reason.

/** Who asked for a refund: the system (a store refund, a not-approved badge) or an admin. */
export const initiatedText = (item: Pick<AdminRefund, 'initiated_by' | 'admin_id'>) =>
  item.initiated_by === 'system'
    ? t('admin.billing.refund_by_system')
    : t('admin.billing.refund_by_admin', { id: item.admin_id ? shortId(item.admin_id) : '—' });

export const refundReasonLabel = (reason: string) =>
  t(`admin.billing.refund_reason_${reason}` as MessageKey);
