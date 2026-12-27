import { ConversationsPageSchema, MatchesPageSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import { isAppError } from './errors';
import { dateLocale } from './format';
import { dateFormatter } from './intl-cache';

/**
 * D8 Chats and ES3 (MOD-08-MOB-01, P-0811): the conversations (newest message first) and the
 * fresh matches row above them. Both live in memory only (1MM-STD-12 §3.3: the chat list is never
 * persisted), so offline shows the last list read, with its age. The socket's events refetch them
 * (`CHAT_LIST_EVENTS`); while it is down the screen polls (`useRealtimePoll`, P-0810).
 */

export type ConversationsPage = z.infer<typeof ConversationsPageSchema>;
export type ConversationRow = ConversationsPage['items'][number];
export type MatchesPage = z.infer<typeof MatchesPageSchema>;
export type FreshMatch = MatchesPage['items'][number];

export const CONVERSATIONS_KEY = ['chats', 'conversations'] as const;
export const FRESH_MATCHES_KEY = ['chats', 'fresh-matches'] as const;

/**
 * The events after which the list is read again (PLAN §4.2: D8 refreshes on them). A conversation's
 * own events change its row; a match or an intro changes the fresh matches row.
 */
export const CHAT_LIST_EVENTS = {
  conversations: [
    'message.new',
    'message.deleted',
    'read.updated',
    'conversation.closed',
    'request.updated',
    'intro.decided',
  ],
  matches: [
    'match.created',
    'maybe.created',
    'intro.opened',
    'intro.started',
    'intro.ended',
    'intro.decided',
  ],
} as const;

type Call = (
  path: string,
  init?: { params?: { query?: Record<string, string> } },
) => Promise<{ data?: unknown }>;
export interface ChatsClient {
  GET: Call;
}

/** Pages read at most by `everyConversation`: far past any plan's chats; more is an error. */
export const EVERY_CONVERSATION_MAX_PAGES = 50;

/**
 * Every conversation, every page (P-1011, M19): BL6's kept chats are chosen from all of them, so a
 * Save never leaves out the ones past the first page. `read` is the page reader (`chatsCalls`'s).
 */
export const everyConversation = async (
  read: (cursor?: string) => Promise<ConversationsPage>,
): Promise<ConversationRow[]> => {
  const items: ConversationRow[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < EVERY_CONVERSATION_MAX_PAGES; page += 1) {
    const next = await read(cursor);
    items.push(...next.items);
    if (!next.next_cursor) return items;
    cursor = next.next_cursor;
  }
  // Past the cap the list would be partial, and a Save would leave chats out without saying so:
  // fail, so BL6 shows the error instead.
  throw new Error(`more than ${EVERY_CONVERSATION_MAX_PAGES} pages of conversations`);
};

export interface ChatsCalls {
  conversations: (cursor?: string) => Promise<ConversationsPage>;
  /** Null when the plan has no 1-minute intro (403 `entitlement`): the row is not shown. */
  freshMatches: () => Promise<MatchesPage | null>;
}

export const createChatsCalls = (client: ChatsClient): ChatsCalls => ({
  conversations: async (cursor) =>
    parseResponse(
      ConversationsPageSchema,
      (await client.GET('/v1/conversations', cursor ? { params: { query: { cursor } } } : {})).data,
    ),
  freshMatches: async () => {
    try {
      return parseResponse(MatchesPageSchema, (await client.GET('/v1/matches')).data);
    } catch (thrown) {
      if (isAppError(thrown) && thrown.reason === 'entitlement') return null;
      throw thrown;
    }
  },
});

export const chatsCalls = createChatsCalls(api as unknown as ChatsClient);

/** Whole hours left before an intro expires, never below 0; null without an expiry. */
export const hoursLeft = (expiresAt: string | null, now: number): number | null => {
  if (!expiresAt) return null;
  return Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 3_600_000));
};

/**
 * A row's time: the time of day today, the weekday this past week, else the date (the member's
 * locale; `en` and `pcm` read as en-NG, as elsewhere in the app).
 */
export const rowTime = (iso: string, now: number, locale: string): string => {
  const at = new Date(iso);
  const tag = dateLocale(locale);
  const today = new Date(now);
  const sameDay =
    at.getFullYear() === today.getFullYear() &&
    at.getMonth() === today.getMonth() &&
    at.getDate() === today.getDate();
  if (sameDay) return dateFormatter(tag, { hour: '2-digit', minute: '2-digit' }).format(at);
  if (now - at.getTime() < 6 * 86_400_000) {
    return dateFormatter(tag, { weekday: 'short' }).format(at);
  }
  return dateFormatter(tag, { day: 'numeric', month: 'short' }).format(at);
};
