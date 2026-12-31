import { PENDING_CAUSES, type AdminPendingFulfilmentSchema } from '@1minitman/contracts';
import type { z } from 'zod';

// Admin spec A19's waiting payments (P-1311, TRX-1085; the API is P-1301's, TRX-1075): every paid
// row not yet fulfilled, oldest first, with why it waits and what settles it. A `renewal_unmatched`
// row (a Flutterwave charge on the member's own live plan, maybe a real renewal) is looked into
// first; its refund then needs the admin's explicit confirmation as well as the refund reason.

export type AdminPendingFulfilment = z.infer<typeof AdminPendingFulfilmentSchema>;
export type PendingCause = (typeof PENDING_CAUSES)[number];
export { PENDING_CAUSES };

/** The failure code the API keeps on a payment that may be the member's real renewal. */
export const UNMATCHED_RENEWAL = 'renewal_unmatched';

export type PendingAction = 'investigate' | 'refund';

/**
 * The row's actions, the first one primary: what `next_step` says first, then the other.
 * Investigate is always offered (the transaction's detail, `billing.read`); Refund only to
 * `billing.refund` holders.
 */
export const pendingActions = (
  row: Pick<AdminPendingFulfilment, 'next_step'>,
  canRefund: boolean,
): PendingAction[] => {
  const order: PendingAction[] =
    row.next_step === 'investigate' ? ['investigate', 'refund'] : ['refund', 'investigate'];
  return order.filter((action) => action !== 'refund' || canRefund);
};

/** Whether a refund of this payment needs the unmatched-renewal confirmation (P-1301). */
export const needsRenewalCheck = (failureCode: string | null | undefined) =>
  failureCode === UNMATCHED_RENEWAL;
