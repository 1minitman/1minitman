import type { ActivityItem, ActivityPage, CursorQuery, ThreadOther } from '@1minitman/contracts';
import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { inboxItems } from '@1minitman/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import { signedPhoto } from '../../member-profile/application/photo-variants';
import type { SignedWithVariants } from '../../member-profile/application/photo-variants';
import { otherMemberCard } from '../../messaging/infrastructure/other-member';

// D16 (MOD-11-API-03; rule 3; TRX-151, TRX-190; GAP-MOD11-71). Every query runs as the member:
// `inbox_items` has row-level security (`inbox_own`), and each statement names the member too.
//
// P-1416 (TRX-1191, migration 0377; GAP-MOD11-53): a row is a template's, rendered by the client
// from the template's keys, or a broadcast's, whose `params` hold the copy sent (`title`, `body`);
// a broadcast row has no actor.
//
// P-1415 (TRX-1190; GAP-MOD11-71; coordinator, 1 Jan 2027): a row's actor (`actor_user_id`, written
// since 0300) is shown as the chat thread shows another member (`otherMemberCard`, the same query
// and `profiles_read`), so the inbox never shows more than chat; and only when the viewer may see
// them at all: no block either way (profiles_read), not hidden by the viewer (D4's Hide,
// `hidden_profiles`), and a live account with a profile that is not hidden (`member_listed()`,
// P-1031). Otherwise the row keeps its text and has no actor.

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

/** Signs an actor's main photo with its sizes, as the chat thread does (`signChatPhoto`). */
export type ActorPhotoSigner = (
  userId: string,
  mediaId: string,
) => Promise<SignedWithVariants | null>;

interface ActorCard {
  user_id: string;
  nickname: string | null;
  photo: string | null;
  is_verified: boolean;
}

/** The actors of one page the viewer may see; an actor left out is not in the map. */
const visibleActors = async (
  tx: Tx,
  memberId: string,
  actorIds: readonly string[],
): Promise<Map<string, ActorCard>> => {
  if (actorIds.length === 0) return new Map();
  const found = (await tx.execute(sql`
    SELECT a.id::text AS user_id, card.nickname, card.photo, card.is_verified
      FROM unnest(${`{${actorIds.join(',')}}`}::uuid[]) AS a(id)
      JOIN ${otherMemberCard(sql`a.id`)} card ON card.readable
     WHERE member_listed(a.id)
       AND NOT EXISTS (SELECT 1 FROM hidden_profiles h
                        WHERE h.user_id = ${memberId}::uuid AND h.hidden_user_id = a.id)`)) as unknown as ActorCard[];
  return new Map(found.map((card) => [card.user_id, card]));
};

export const createMemberActivity = (
  database: Database,
  signActorPhoto: ActorPhotoSigner = () => Promise.resolve(null),
): MemberActivity => ({
  list: async (memberId, query) => {
    const read = await withMemberTx(database, memberId, async (tx) => {
      const page = activityList.plan({ ...query, sort: 'created_at' });
      const found = await tx
        .select({
          id: inboxItems.id,
          templateCode: inboxItems.templateCode,
          broadcastId: inboxItems.broadcastId,
          titleKey: sql<string | null>`t.title_key`,
          bodyKey: sql<string | null>`t.body_key`,
          params: inboxItems.params,
          deepLink: inboxItems.deepLink,
          groupKey: inboxItems.groupKey,
          readAt: inboxItems.readAt,
          createdAt: inboxItems.createdAt,
          actorUserId: inboxItems.actorUserId,
          cursor_key: page.key,
        })
        .from(inboxItems)
        .leftJoin(sql`notification_templates t`, sql`t.code = ${inboxItems.templateCode}`)
        .where(and(eq(inboxItems.userId, memberId), page.where))
        .orderBy(...page.orderBy)
        .limit(page.fetch);
      const [unread] = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM inbox_items
         WHERE user_id = ${memberId}::uuid AND read_at IS NULL`)) as unknown as { n: number }[];
      const actorIds = [
        ...new Set(found.map((row) => row.actorUserId).filter((id): id is string => id !== null)),
      ];
      return {
        page,
        found,
        unread: unread?.n ?? 0,
        actors: await visibleActors(tx, memberId, actorIds),
      };
    });
    // Photos are signed after the transaction, once per actor, as the chat thread signs them.
    const actors = new Map<string, ThreadOther>();
    for (const [id, card] of read.actors) {
      const signed = await signedPhoto(card.photo, (mediaId) => signActorPhoto(id, mediaId));
      actors.set(id, {
        user_id: id,
        nickname: card.nickname,
        photo_url: signed.url,
        photo_media_id: signed.mediaId,
        photo_variants: signed.variants,
        is_verified: card.is_verified === true,
      });
    }
    const out = read.page.toResponse(read.found, (row): ActivityItem => {
      const params = (row.params ?? {}) as Record<string, unknown>;
      const times = {
        read_at: row.readAt ? iso(row.readAt) : null,
        created_at: iso(row.createdAt),
      };
      // ck_inbox_items_source: exactly one of the two; ck_inbox_items_broadcast_copy: the copy.
      if (row.broadcastId !== null) {
        return {
          kind: 'broadcast',
          id: row.id,
          broadcast_id: row.broadcastId,
          title: String(params.title),
          body: String(params.body),
          deep_link: row.deepLink,
          group_key: null,
          ...times,
          actor: null,
        };
      }
      return {
        kind: 'template',
        id: row.id,
        template_code: row.templateCode ?? '',
        title_key: row.titleKey ?? '',
        body_key: row.bodyKey ?? '',
        params,
        deep_link: row.deepLink,
        group_key: row.groupKey,
        ...times,
        actor: row.actorUserId ? (actors.get(row.actorUserId) ?? null) : null,
      };
    });
    return { ...out, unread_count: read.unread };
  },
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
