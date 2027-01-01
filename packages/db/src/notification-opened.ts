import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// P-1384 (TRX-1159; GAP-STD18-04): the app reports a tap on a push. `mark_notification_opened()`
// (migration 0372) reads the member from the transaction (`app_current_user_id()`), so this runs
// only in that member's own transaction (`withMemberTx`).

/**
 * Marks the member's own sent push `opened`. True when it is opened now or already was; false
 * when the member has no sent push with this id (not theirs, not a push, or never sent).
 */
export const markNotificationOpened = async (tx: Tx, notificationId: string): Promise<boolean> => {
  const [row] = (await tx.execute(
    sql`SELECT mark_notification_opened(${notificationId}::uuid) AS opened`,
  )) as unknown as { opened: boolean }[];
  return row?.opened === true;
};
