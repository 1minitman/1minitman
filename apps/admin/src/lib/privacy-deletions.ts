import type { AdminDeletionItemSchema, DeletionStatus } from '@1minitman/contracts';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import type { PrivacySearch } from './legal-holds';

// A36's Deletions tab (P-1418, TRX-1193; [ADM A36]; MOD-16 plan §3.2): the register of
// `account_deletions` with each member's hold state, read only. A row's state comes from the shared
// helper of P-1417 (`deletion-state.ts`), so an executed deletion with storage objects still
// pending (P-1406) never reads as complete. "Erase now" is P-1445.

export type AdminDeletion = z.infer<typeof AdminDeletionItemSchema>;

/** The permission the tab needs (`GET /admin/v1/privacy/deletions`). */
export const DELETIONS_PERMISSION = 'privacy.requests';

/** The list's query: the URL's status filter and the cursor. */
export const deletionsQueryOf = (
  search: PrivacySearch,
  cursor: string | undefined,
): Record<string, string> => ({
  ...(search.deletion_status ? { status: search.deletion_status } : {}),
  ...(cursor ? { cursor } : {}),
});

const STATUS_LABEL: Record<DeletionStatus, MessageKey> = {
  scheduled: 'admin.deletions.state_scheduled',
  cancelled: 'admin.deletions.state_cancelled',
  executed: 'admin.deletions.filter_executed',
  failed: 'admin.deletions.state_failed',
};

/** The status filter's option for one stored status. */
export const deletionStatusLabel = (status: DeletionStatus) => t(STATUS_LABEL[status]);

/** When the row ended: executed, or cancelled; null while it is still scheduled or failed. */
export const endedAt = (row: Pick<AdminDeletion, 'executed_at' | 'cancelled_at'>) =>
  row.executed_at ?? row.cancelled_at;
