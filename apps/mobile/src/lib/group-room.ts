import {
  GroupDetailSchema,
  GroupMembershipSchema,
  GroupMessagesPageSchema,
  GroupPinnedSchema,
  GroupReactionsSchema,
  SendGroupMessageResultSchema,
} from '@1minitman/contracts';
import type { InfiniteData } from '@tanstack/react-query';
import { z } from 'zod';
import { api, parseResponse } from './api';
import { GROUPS_KEY } from './groups';

/**
 * D13 a group's room (MOD-12-MOB-03, P-0868): the group, its messages newest first with older pages
 * by cursor, the pinned strip, sending with a client id (a retry returns the original, rule 13),
 * reply, delete, one reaction per member from `groups.reaction_set`, the read position, and joining.
 * Messages are for active members only (403 `group_role_required` otherwise; coordinator, 23 Dec
 * 2026): anyone else sees the group and Join. Lives in memory only, like D9 (1MM-STD-12 §3.3).
 */

export type GroupDetail = z.infer<typeof GroupDetailSchema>;
export type GroupMembership = z.infer<typeof GroupMembershipSchema>;
export type GroupMessagesPage = z.infer<typeof GroupMessagesPageSchema>;
export type GroupMessage = GroupMessagesPage['items'][number];
export type GroupReactionSummary = GroupMessage['reactions'][number];
export type GroupReactions = z.infer<typeof GroupReactionsSchema>;
export type GroupMessagesData = InfiniteData<GroupMessagesPage>;

export const groupKey = (groupId: string) => [...GROUPS_KEY, 'room', groupId] as const;
export const groupMessagesKey = (groupId: string) =>
  [...GROUPS_KEY, 'room', groupId, 'messages'] as const;
export const groupPinnedKey = (groupId: string) =>
  [...GROUPS_KEY, 'room', groupId, 'pinned'] as const;

/** `groups.message_max_chars`: the ceiling (`GROUP_MESSAGE_BODY_CEILING`) until configured. */
export const GROUP_MESSAGE_MAX_DEFAULT = 2000;
export const GroupMessageMaxSchema = z.number().int().min(1).max(2000);

/**
 * `groups.reaction_set` (TRX-101): not seeded until the owner supplies it (GAP-MOD12-36), and the
 * API answers 409 `illegal_state` until then, so reacting is hidden while it is unset. Received
 * reactions still show.
 */
export const GroupReactionSetSchema = z.array(z.string().min(1).max(16)).min(1).nullable();

/** Posting needs `groups.post` in a `premium_plus` group (rule 10; upsell D15). */
export const GROUP_POST_ENTITLEMENT = 'groups.post';
/** Joining needs the Black Badge (TRX-002; upsell B0). */
export const GROUP_JOIN_ENTITLEMENT = 'groups.join';

export interface SendGroupText {
  clientMsgId: string;
  body: string;
  replyTo: string | null;
}

type Init = {
  params?: { path?: Record<string, string>; query?: Record<string, string> };
  body?: unknown;
};
type Call = (path: string, init?: Init) => Promise<{ data?: unknown }>;
export interface GroupRoomClient {
  GET: Call;
  POST: Call;
  PUT: Call;
  DELETE: Call;
}

export interface GroupRoomCalls {
  detail: (groupId: string) => Promise<GroupDetail>;
  messages: (groupId: string, cursor?: string | null) => Promise<GroupMessagesPage>;
  pinned: (groupId: string) => Promise<GroupMessage[]>;
  send: (groupId: string, text: SendGroupText) => Promise<GroupMessage>;
  remove: (groupId: string, messageId: string) => Promise<void>;
  react: (groupId: string, messageId: string, emoji: string) => Promise<GroupReactions>;
  unreact: (groupId: string, messageId: string) => Promise<void>;
  read: (groupId: string, lastReadMessageId: string) => Promise<void>;
  /** `POST /v1/groups/{id}/join`: `public` joins at once, `ask` waits for approval (rule 8). */
  join: (groupId: string) => Promise<GroupMembership>;
}

const group = (groupId: string) => ({ path: { id: groupId } });
const message = (groupId: string, messageId: string) => ({
  path: { id: groupId, messageId },
});

export const createGroupRoomCalls = (client: GroupRoomClient): GroupRoomCalls => ({
  detail: async (groupId) =>
    parseResponse(
      GroupDetailSchema,
      (await client.GET('/v1/groups/{id}', { params: group(groupId) })).data,
    ),
  messages: async (groupId, cursor) =>
    parseResponse(
      GroupMessagesPageSchema,
      (
        await client.GET('/v1/groups/{id}/messages', {
          params: { ...group(groupId), ...(cursor ? { query: { cursor } } : {}) },
        })
      ).data,
    ),
  pinned: async (groupId) =>
    parseResponse(
      GroupPinnedSchema,
      (await client.GET('/v1/groups/{id}/pinned', { params: group(groupId) })).data,
    ).items,
  send: async (groupId, text) =>
    parseResponse(
      SendGroupMessageResultSchema,
      (
        await client.POST('/v1/groups/{id}/messages', {
          params: group(groupId),
          body: {
            client_msg_id: text.clientMsgId,
            body: text.body,
            ...(text.replyTo ? { reply_to_id: text.replyTo } : {}),
          },
        })
      ).data,
    ).message,
  remove: async (groupId, messageId) => {
    await client.DELETE('/v1/groups/{id}/messages/{messageId}', {
      params: message(groupId, messageId),
    });
  },
  react: async (groupId, messageId, emoji) =>
    parseResponse(
      GroupReactionsSchema,
      (
        await client.PUT('/v1/groups/{id}/messages/{messageId}/reaction', {
          params: message(groupId, messageId),
          body: { emoji },
        })
      ).data,
    ),
  unreact: async (groupId, messageId) => {
    await client.DELETE('/v1/groups/{id}/messages/{messageId}/reaction', {
      params: message(groupId, messageId),
    });
  },
  read: async (groupId, lastReadMessageId) => {
    await client.POST('/v1/groups/{id}/read', {
      params: group(groupId),
      body: { last_read_message_id: lastReadMessageId },
    });
  },
  join: async (groupId) =>
    parseResponse(
      GroupMembershipSchema,
      (await client.POST('/v1/groups/{id}/join', { params: group(groupId) })).data,
    ),
});

export const groupRoomCalls = createGroupRoomCalls(api as unknown as GroupRoomClient);

/** All loaded messages, newest first, each once (a page boundary can repeat one). */
export const groupMessages = (data: GroupMessagesData | undefined): GroupMessage[] => {
  const seen = new Set<string>();
  const out: GroupMessage[] = [];
  for (const page of data?.pages ?? []) {
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
};

const mapMessages = (
  data: GroupMessagesData | undefined,
  change: (item: GroupMessage) => GroupMessage,
): GroupMessagesData | undefined =>
  data && {
    ...data,
    pages: data.pages.map((page) => ({ ...page, items: page.items.map(change) })),
  };

/** A new or sent message at the top of the newest page, unless it is already there. */
export const withGroupMessage = (data: GroupMessagesData | undefined, item: GroupMessage) => {
  if (!data || groupMessages(data).some((known) => known.id === item.id)) return data;
  const [first, ...rest] = data.pages;
  if (!first) return data;
  return { ...data, pages: [{ ...first, items: [item, ...first.items] }, ...rest] };
};

/** A deleted message keeps its place with no body (the contract's own shape). */
export const withGroupDeleted = (
  data: GroupMessagesData | undefined,
  messageId: string,
  deletedAt: string,
) =>
  mapMessages(data, (item) =>
    item.id === messageId ? { ...item, body: null, reactions: [], deleted_at: deletedAt } : item,
  );

/**
 * A message's reactions after a change. The socket's summary has no reactor ids (GAP-MOD12-19), so
 * whether one is the viewer's comes from `mine` when given (the viewer's own change), else from
 * what was known.
 */
export const withGroupReactions = (
  data: GroupMessagesData | undefined,
  messageId: string,
  reactions: readonly { emoji: string; count: number; mine?: boolean }[],
) =>
  mapMessages(data, (item) => {
    if (item.id !== messageId) return item;
    const before = new Map(item.reactions.map((reaction) => [reaction.emoji, reaction.mine]));
    return {
      ...item,
      reactions: reactions.map((reaction) => ({
        emoji: reaction.emoji,
        count: reaction.count,
        mine: reaction.mine ?? before.get(reaction.emoji) ?? false,
      })),
    };
  });

/** The viewer's reaction removed: their emoji's count drops, and goes at zero. */
export const withoutMyReaction = (data: GroupMessagesData | undefined, messageId: string) =>
  mapMessages(data, (item) =>
    item.id !== messageId
      ? item
      : {
          ...item,
          reactions: item.reactions.flatMap((reaction) =>
            !reaction.mine
              ? [reaction]
              : reaction.count > 1
                ? [{ ...reaction, count: reaction.count - 1, mine: false }]
                : [],
          ),
        },
  );

/** The newest message sent by someone else or the server: what the read position moves to. */
export const newestGroupFromOthers = (items: readonly GroupMessage[], me: string | null) =>
  items.find((item) => item.sender_id !== me) ?? null;

/** Whether the viewer is an active member. */
export const isActiveMember = (detail: GroupDetail | undefined) => detail?.my?.status === 'active';

export type PostBlock =
  'not_member' | 'paused' | 'admins_only' | 'needs_premium' | 'entitlements_unknown' | null;

/**
 * Why the viewer cannot post here, or null when they can (rule 10, as the API checks it): an active
 * member of an active group; in an `admins` group the owner or an admin; and in every group
 * `groups.post` (from `/me/entitlements`, GAP-MOD12-49), owners and admins too (P-1307). The API still decides; a refusal is shown as it comes.
 * P-1013 (TRX-789) M8: entitlements not read yet (loading, or the read failed) are
 * `entitlements_unknown`, never `needs_premium`: the screen shows loading or an error with Retry,
 * not the upsell.
 */
export const postBlock = (
  detail: GroupDetail | undefined,
  entitlements: Partial<Record<string, unknown>> | undefined,
): PostBlock => {
  if (!detail || !isActiveMember(detail)) return 'not_member';
  if (detail.status === 'paused') return 'paused';
  // P-1307 (TRX-1081), as the API since P-1304: in an admins-only group a member is refused for the
  // role; an owner or admin then needs groups.post like anyone else (a lapsed one gets the upsell).
  if (detail.post_rule === 'admins' && detail.my?.role === 'member') return 'admins_only';
  if (entitlements === undefined) return 'entitlements_unknown';
  return entitlements[GROUP_POST_ENTITLEMENT] === true ? null : 'needs_premium';
};

/**
 * P-1013 (TRX-789) M6: a group read refused as `not_found` (gone, or hidden) or `feature_disabled`
 * (groups are off, 404): reading again cannot help, so the screen says the group isn't available
 * and offers no Retry.
 */
export const groupUnavailable = (reason: string) =>
  reason === 'not_found' || reason === 'feature_disabled';
