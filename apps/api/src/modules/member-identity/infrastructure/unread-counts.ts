import { unreadActivitySql, unreadChatsSql, withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// The `unread` object of `GET /v1/me` (P-0882; TRX-035, GAP-MOD00-06; [DD §14]): the four counts
// [DD §14] names for the tab badges, each counted exactly as the list it opens counts, in the
// member's own transaction (row-level security applies):
//   * chats: D8's conversations with unread messages (`v_chat_list`: not hidden, not archived,
//     not closed). Muted ones count: a mute stops pushes, not the badge (coordinator ruling Q2).
//   * likes: D1's "Likes 12", MOD-07's new likes (`GET /v1/likes/summary`'s `new_likes`, rule 21:
//     not yet seen); passed in, so the badge and D7F can never disagree. Every member sees the
//     count (MOD-07 D7: without `likes.see_who`, "count only").
//   * activity: D16's unread inbox rows (`GET /v1/activity`'s `unread_count`).
//   * requests: H7's pending Direct Specs not expired, from a sender the member may see (the
//     Direct Spec inbox's own filter).
// `v_unread_counts` is not read: it counts archived and closed conversations, which D8 does not
// show (recorded in P-0882). Group chats have no named count yet (GAP-MOD00-98). The chats and
// activity counts are `@1minitman/db`'s (`unread-badge.ts`), shared with the worker's iOS push
// badge (P-1385, GAP-STD18-03).

export interface MeUnread {
  chats: number;
  likes: number;
  activity: number;
  requests: number;
}

export interface UnreadCounts {
  counts(memberId: string): Promise<MeUnread>;
}

export const postgresUnreadCounts = (
  database: Database,
  likes: { newLikes(memberId: string): Promise<number> },
): UnreadCounts => ({
  async counts(memberId) {
    const [own, newLikes] = await Promise.all([
      withMemberTx(database, memberId, async (tx) => {
        const [row] = (await tx.execute(sql`
          SELECT
            ${unreadChatsSql(memberId)} AS chats,
            ${unreadActivitySql(memberId)} AS activity,
            (SELECT count(*)::int FROM dm_requests d
               JOIN profiles p ON p.user_id = d.sender_id
               JOIN users u ON u.id = d.sender_id
              WHERE d.recipient_id = ${memberId}::uuid AND d.status = 'pending'
                AND d.expires_at > now()) AS requests`)) as unknown as {
          chats: number;
          activity: number;
          requests: number;
        }[];
        return row!;
      }),
      likes.newLikes(memberId),
    ]);
    return {
      chats: Number(own.chats),
      likes: newLikes,
      activity: Number(own.activity),
      requests: Number(own.requests),
    };
  },
});

/** What `GET /v1/me` answers when no counter is wired (documents, tests of other modules). */
export const NO_UNREAD: MeUnread = { chats: 0, likes: 0, activity: 0, requests: 0 };
