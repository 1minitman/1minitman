import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from './transactions';

// The unread counts the app shows, in one place (P-1385; TRX-017, TRX-035; GAP-STD18-03): the API's
// `GET /v1/me` `unread` (P-0882) and the worker's iOS push badge read the same definitions, so the
// icon a push sets and the one the app sets on resume agree.
//   * chats: D8's conversations with unread messages (`v_chat_list`: not hidden, not archived, not
//     closed). Muted ones count: a mute stops pushes, not the badge (coordinator ruling Q2).
//   * activity: D16's unread inbox rows.
// `v_unread_counts` is not read: it counts archived and closed conversations, which D8 does not
// show (recorded in P-0882).

/** D8's conversations of the member with unread messages. */
export const unreadChatsSql = (memberId: string): SQL =>
  sql`(SELECT count(*)::int FROM v_chat_list v
        WHERE v.user_id = ${memberId}::uuid AND v.unread_count > 0)`;

/** D16's unread inbox rows of the member. */
export const unreadActivitySql = (memberId: string): SQL =>
  sql`(SELECT count(*)::int FROM inbox_items i
        WHERE i.user_id = ${memberId}::uuid AND i.read_at IS NULL)`;

/**
 * The in-app rows of the member that are due and not yet written to the inbox. A template's push
 * is enqueued before its in-app row (`{push,in_app}`), so it is sent first: without these its own
 * inbox row would be missing from the badge it carries. Broadcast in-app rows are left out (they
 * wait, `in_app_content_not_in_v1`).
 */
const dueInAppSql = (memberId: string): SQL =>
  sql`(SELECT count(*)::int FROM notifications n
        WHERE n.user_id = ${memberId}::uuid AND n.channel = 'in_app'
          AND n.template_code IS NOT NULL
          AND n.status IN ('queued', 'batched', 'throttled')
          AND n.scheduled_for <= now())`;

/**
 * The app-icon badge on a push (TRX-017, GAP-STD18-03): `chats + activity`, the activity counting
 * the due in-app rows that are about to become inbox rows. Read by the worker, which sees every row.
 */
export const pushBadgeCount = async (tx: Tx, memberId: string): Promise<number> => {
  const [row] = (await tx.execute(
    sql`SELECT ${unreadChatsSql(memberId)} + ${unreadActivitySql(memberId)}
                 + ${dueInAppSql(memberId)} AS badge`,
  )) as unknown as { badge: number }[];
  return Number(row?.badge ?? 0);
};
