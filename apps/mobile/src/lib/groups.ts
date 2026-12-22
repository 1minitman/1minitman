import { GroupsPageSchema, type GROUP_TOPICS } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * Groups on mobile (MOD-12; D12 and ES4 in P-0867). The list a member sees: the groups they are in
 * ("mine", with their unread count) and the ones they may join, nearest first or by search and
 * topic. Invite-only groups are never listed (the server's own rule). The lists live in memory
 * only, like the chats list (1MM-STD-12 §3.3): offline shows the last read, with its age.
 */

export type GroupsPage = z.infer<typeof GroupsPageSchema>;
export type GroupCard = GroupsPage['items'][number];
export type GroupTopic = (typeof GROUP_TOPICS)[number];

export interface GroupsQuery {
  mine?: boolean;
  near?: boolean;
  q?: string;
  topic?: GroupTopic | null;
}

export const GROUPS_KEY = ['groups'] as const;
export const groupsKey = (query: GroupsQuery) =>
  [
    ...GROUPS_KEY,
    query.mine ? 'mine' : 'discover',
    query.q ?? '',
    query.topic ?? '',
    query.near ? 'near' : '',
  ] as const;

/** The socket events after which the lists are read again (MOD-12 §4). */
export const GROUP_LIST_EVENTS = {
  /** A group changed (status, membership): both lists. */
  all: ['group.updated'],
  /** A new message: the member's own groups' unread counts. */
  mine: ['group.message.new'],
} as const;

/** The search starts after a pause in typing. */
export const GROUP_SEARCH_PAUSE_MS = 300;

type Call = (
  path: string,
  init?: { params?: { query?: Record<string, string> } },
) => Promise<{ data?: unknown }>;
export interface GroupsClient {
  GET: Call;
}

export interface GroupsCalls {
  /** `GET /v1/groups`: one page; `mine` lists the member's own, else the ones they may join. */
  list: (query: GroupsQuery, cursor?: string | null) => Promise<GroupsPage>;
}

export const createGroupsCalls = (client: GroupsClient): GroupsCalls => ({
  list: async (query, cursor) => {
    const params: Record<string, string> = {};
    if (query.mine) params.mine = 'true';
    if (query.near) params.near = 'true';
    if (query.q) params.q = query.q;
    if (query.topic) params.topic = query.topic;
    if (cursor) params.cursor = cursor;
    return parseResponse(
      GroupsPageSchema,
      (await client.GET('/v1/groups', { params: { query: params } })).data,
    );
  },
});

export const groupsCalls = createGroupsCalls(api as unknown as GroupsClient);

/** "99+" past 99, like the chats list. */
export const unreadLabel = (count: number) => (count > 99 ? '99+' : String(count));
