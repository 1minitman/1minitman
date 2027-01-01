import { markNotificationOpened, withMemberTx, type Database } from '@1minitman/db';

// A tap on a push (P-1384; TRX-037, TRX-1159; GAP-STD18-04). The statement lives in `@1minitman/db`
// (`notification-opened.ts`, migration 0372's definer); it reads the member from their own
// transaction, so another member's id is simply not found.

export interface MemberNotificationOpens {
  /** True when the member's own sent push is opened now or already was; false otherwise. */
  open(memberId: string, notificationId: string): Promise<boolean>;
}

export const createMemberNotificationOpens = (database: Database): MemberNotificationOpens => ({
  open: (memberId, notificationId) =>
    withMemberTx(database, memberId, (tx) => markNotificationOpened(tx, notificationId)),
});
