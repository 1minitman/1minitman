import type { ActivityItem, ActivityPage, CursorQuery } from '@1minitman/contracts';
import { withMemberTx, type Database } from '@1minitman/db';
import { inboxItems } from '@1minitman/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';

// D16 (MOD-11-API-03; rule 3; TRX-151, TRX-190; GAP-MOD11-71). Every query runs as the member:
// `inbox_items` has row-level security (`inbox_own`), and each statement names the member too.

export interface MemberActivity {
  list(memberId: string, query: CursorQuery): Promise<ActivityPage>;
  /** Marks the member's unread rows read; the number marked. */
  readAll(memberId: string): Promise<number>;
}

/** Newest first; the uuid v7 id breaks ties (`idx_inbox_user`). */
export const activityList = defineKeysetList({
  list: 'member.activity',
  sorts: {
    created_at: { column: inboxItems.createdAt, kind: 'timestamp', direction: 'desc' },
  },
  id: inboxItems.id,
});

const iso = (value: Date | string) => new Date(value).toISOString();

export const createMemberActivity = (database: Database): MemberActivity => ({
  list: (memberId, query) =>
    withMemberTx(database, memberId, async (tx) => {
      const page = activityList.plan({ ...query, sort: 'created_at' });
      const found = await tx
        .select({
          id: inboxItems.id,
          templateCode: inboxItems.templateCode,
          titleKey: sql<string>`t.title_key`,
          bodyKey: sql<string>`t.body_key`,
          params: inboxItems.params,
          deepLink: inboxItems.deepLink,
          groupKey: inboxItems.groupKey,
          readAt: inboxItems.readAt,
          createdAt: inboxItems.createdAt,
          cursor_key: page.key,
        })
        .from(inboxItems)
        .innerJoin(sql`notification_templates t`, sql`t.code = ${inboxItems.templateCode}`)
        .where(and(eq(inboxItems.userId, memberId), page.where))
        .orderBy(...page.orderBy)
        .limit(page.fetch);
      const [unread] = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM inbox_items
         WHERE user_id = ${memberId}::uuid AND read_at IS NULL`)) as unknown as { n: number }[];
      const out = page.toResponse(found, (row): ActivityItem => ({
        id: row.id,
        template_code: row.templateCode,
        title_key: row.titleKey,
        body_key: row.bodyKey,
        params: (row.params ?? {}) as Record<string, unknown>,
        deep_link: row.deepLink,
        group_key: row.groupKey,
        read_at: row.readAt ? iso(row.readAt) : null,
        created_at: iso(row.createdAt),
      }));
      return { ...out, unread_count: unread?.n ?? 0 };
    }),
  readAll: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const marked = await tx
        .update(inboxItems)
        .set({ readAt: sql`now()` })
        .where(and(eq(inboxItems.userId, memberId), isNull(inboxItems.readAt)))
        .returning({ id: inboxItems.id });
      return marked.length;
    }),
});
