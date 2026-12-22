import {
  ConversationMediaPageSchema,
  ConversationSearchPageSchema,
  ParticipantStateSchema,
  MessageReactionSchema,
  SendMessageResultSchema,
  ThreadPageSchema,
} from '@1minitman/contracts';
import type { InfiniteData } from '@tanstack/react-query';
import { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * D9 the chat thread (MOD-08-MOB-03, P-0813): one conversation's messages, newest first, older
 * pages by `before`; sending with a client id so a retry is a safe replay; reply, delete, one
 * reaction per member, the read mark, and search across conversations for D8. The thread lives in
 * memory only, like the list (1MM-STD-12 §3.3). Messages are never queued: with no connection a
 * send fails visibly (the outbox and ES6 are MOD-08-MOB-04).
 */

/**
 * The thread page. Since P-0837 it names the other member (`other`: who they are, their photo and
 * the verified mark) and the conversation's `match_id` (null for a Direct Spec chat), which D9's
 * header, D10 and Unmatch read.
 */
export type ThreadPage = z.infer<typeof ThreadPageSchema>;
export type ThreadOther = NonNullable<ThreadPage['other']>;
export type Message = ThreadPage['items'][number];
export type Participant = ThreadPage['participant'];
export type ReadWatermark = NonNullable<ThreadPage['read_watermark']>;
export type MessageReaction = z.infer<typeof MessageReactionSchema>;
export type SendResult = z.infer<typeof SendMessageResultSchema>;
export type SearchPage = z.infer<typeof ConversationSearchPageSchema>;
export type SearchHit = SearchPage['items'][number];
export type MediaPage = z.infer<typeof ConversationMediaPageSchema>;
export type MediaItem = MediaPage['items'][number];
/** `PATCH /v1/conversations/{id}`: `send_read_receipts` null follows the member's own setting. */
export interface ConversationChange {
  muted?: boolean;
  archived?: boolean;
  send_read_receipts?: boolean | null;
}
export type ThreadData = InfiniteData<ThreadPage>;

export const threadKey = (conversationId: string) => ['chat', 'thread', conversationId] as const;
export const searchKey = (q: string, conversationId: string | null = null) =>
  ['chat', 'search', q, conversationId] as const;
export const mediaKey = (conversationId: string) => ['chat', 'media', conversationId] as const;

/** The socket events about one conversation's thread; each carries `conversation_id`. */
export const THREAD_EVENTS = [
  'message.new',
  'message.deleted',
  'message.reaction',
  'read.updated',
  'conversation.closed',
] as const;

/** `chat.message_max_chars`: the seeded default (range 1–2,000). */
export const MESSAGE_MAX_DEFAULT = 2000;
export const MessageMaxSchema = z.number().int().min(1).max(2000);

/**
 * The reaction picker while `chat.reaction_set` is not set (GAP-MOD08-09, coordinator 22 Dec
 * 2026). Reactions received outside the set still show.
 */
export const REACTIONS_DEFAULT: readonly string[] = ['❤️', '😂', '😮', '😢', '👍', '🙏'];
export const ReactionSetSchema = z.array(z.string().min(1).max(16)).min(1);

/** Search starts at this many characters (`CONVERSATION_SEARCH_MIN`). */
export const SEARCH_MIN = 2;

/** `typing.start` at most this often while typing; `typing.stop` after this long idle. */
export const TYPING_RESEND_MS = 4_000;
export const TYPING_IDLE_MS = 3_000;

type Init = {
  params?: { path?: Record<string, string>; query?: Record<string, string> };
  body?: unknown;
};
type Call = (path: string, init?: Init) => Promise<{ data?: unknown }>;
export interface ThreadClient {
  GET: Call;
  POST: Call;
  PUT: Call;
  PATCH: Call;
  DELETE: Call;
}

export interface SendText {
  clientMsgId: string;
  body: string;
  replyTo: string | null;
  /** Images (P-0817): uploaded `chat_image` media, in order; the body is then their caption. */
  images?: readonly string[];
  /** A voice note (P-0863): one uploaded `chat_voice` medium. */
  voice?: string;
  /** A message effect (P-0836), sent with the message as `effect_key`. */
  effectKey?: string | null;
}

/** `chat.voice_max_seconds`: the seeded default (range 5–300). */
export const CHAT_VOICE_MAX_DEFAULT = 60;
export const ChatVoiceMaxSchema = z.number().int().min(5).max(300);

/** `chat.images_per_message_max`: the seeded default and the schema's ceiling. */
export const IMAGES_MAX_DEFAULT = 10;
export const ImagesMaxSchema = z.number().int().min(1).max(10);

/**
 * Waits before each new try of a send whose images may still be processing (P-0817). The API
 * answers 422 `validation` on `attachments` both while an image is processing and when it can never
 * be sent (GAP-MOD08-67; P-0862 gives processing its own 409), so a few tries, then the member's.
 */
export const MEDIA_WAITS_MS = [2_000, 4_000, 8_000, 16_000] as const;

/**
 * A refusal that may only mean "not processed yet" (GAP-MOD08-67): 422 on a chat message's
 * `attachments`, or on an intro note's `media_id` (P-0863).
 */
export const mayBeProcessing = (error: {
  reason: string;
  fields: readonly { path: string; code: string }[];
}) =>
  // P-0862 (#838) answers 409 `media_not_ready` while processing; until it lands, the 422 below.
  error.reason === 'media_not_ready' ||
  (error.reason === 'validation' &&
    error.fields.some(
      (field) =>
        (field.path.startsWith('attachments') || field.path === 'media_id') &&
        (field.code === 'invalid_format' || field.code === 'not_allowed'),
    ));

export interface ThreadCalls {
  page: (conversationId: string, before?: string | null) => Promise<ThreadPage>;
  send: (conversationId: string, text: SendText) => Promise<SendResult>;
  remove: (messageId: string) => Promise<void>;
  react: (messageId: string, emoji: string) => Promise<MessageReaction>;
  unreact: (messageId: string) => Promise<void>;
  read: (conversationId: string, lastReadMessageId: string) => Promise<void>;
  search: (
    q: string,
    cursor?: string | null,
    conversationId?: string | null,
  ) => Promise<SearchPage>;
  change: (conversationId: string, change: ConversationChange) => Promise<Participant>;
  media: (conversationId: string, cursor?: string | null) => Promise<MediaPage>;
  /** `POST /v1/matches/{id}/unmatch`: final for both members; safe to repeat (204). */
  unmatch: (matchId: string) => Promise<void>;
}

const id = (value: string) => ({ path: { id: value } });

export const createThreadCalls = (client: ThreadClient): ThreadCalls => ({
  page: async (conversationId, before) =>
    parseResponse(
      ThreadPageSchema,
      (
        await client.GET('/v1/conversations/{id}/messages', {
          params: { ...id(conversationId), ...(before ? { query: { before } } : {}) },
        })
      ).data,
    ),
  send: async (conversationId, text) =>
    parseResponse(
      SendMessageResultSchema,
      (
        await client.POST('/v1/conversations/{id}/messages', {
          params: id(conversationId),
          body: {
            client_msg_id: text.clientMsgId,
            kind: text.voice ? 'voice' : text.images?.length ? 'image' : 'text',
            ...(text.effectKey ? { effect_key: text.effectKey } : {}),
            ...(text.body ? { body: text.body } : {}),
            ...(text.replyTo ? { reply_to: text.replyTo } : {}),
            ...(text.voice ? { attachments: [{ media_id: text.voice, position: 0 }] } : {}),
            ...(!text.voice && text.images?.length
              ? {
                  attachments: text.images.map((media_id, position) => ({ media_id, position })),
                }
              : {}),
          },
        })
      ).data,
    ),
  remove: async (messageId) => {
    await client.DELETE('/v1/messages/{id}', { params: id(messageId) });
  },
  react: async (messageId, emoji) =>
    parseResponse(
      MessageReactionSchema,
      (await client.PUT('/v1/messages/{id}/reaction', { params: id(messageId), body: { emoji } }))
        .data,
    ),
  unreact: async (messageId) => {
    await client.DELETE('/v1/messages/{id}/reaction', { params: id(messageId) });
  },
  read: async (conversationId, lastReadMessageId) => {
    await client.POST('/v1/conversations/{id}/read', {
      params: id(conversationId),
      body: { last_read_message_id: lastReadMessageId },
    });
  },
  search: async (q, cursor, conversationId) =>
    parseResponse(
      ConversationSearchPageSchema,
      (
        await client.GET('/v1/conversations/search', {
          params: {
            query: {
              q,
              ...(conversationId ? { conversation_id: conversationId } : {}),
              ...(cursor ? { cursor } : {}),
            },
          },
        })
      ).data,
    ),
  change: async (conversationId, change) =>
    parseResponse(
      ParticipantStateSchema,
      (await client.PATCH('/v1/conversations/{id}', { params: id(conversationId), body: change }))
        .data,
    ),
  media: async (conversationId, cursor) =>
    parseResponse(
      ConversationMediaPageSchema,
      (
        await client.GET('/v1/conversations/{id}/media', {
          params: { ...id(conversationId), ...(cursor ? { query: { cursor } } : {}) },
        })
      ).data,
    ),
  unmatch: async (matchId) => {
    await client.POST('/v1/matches/{id}/unmatch', { params: id(matchId) });
  },
});

export const threadCalls = createThreadCalls(api as unknown as ThreadClient);

/** All loaded messages, newest first, each once (a page boundary can repeat one). */
export const threadMessages = (data: ThreadData | undefined): Message[] => {
  const seen = new Set<string>();
  const out: Message[] = [];
  for (const page of data?.pages ?? []) {
    for (const message of page.items) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      out.push(message);
    }
  }
  return out;
};

const mapMessages = (
  data: ThreadData | undefined,
  change: (message: Message) => Message,
): ThreadData | undefined =>
  data && {
    ...data,
    pages: data.pages.map((page) => ({ ...page, items: page.items.map(change) })),
  };

/** A new or sent message at the top of the newest page, unless it is already there. */
export const withMessage = (data: ThreadData | undefined, message: Message) => {
  if (!data || threadMessages(data).some((known) => known.id === message.id)) return data;
  const [first, ...rest] = data.pages;
  if (!first) return data;
  return { ...data, pages: [{ ...first, items: [message, ...first.items] }, ...rest] };
};

/** A deleted message keeps its place with no body (the contract's own shape). */
export const withDeleted = (data: ThreadData | undefined, messageId: string, deletedAt: string) =>
  mapMessages(data, (message) =>
    message.id === messageId
      ? { ...message, body: null, attachments: [], reactions: [], deleted_at: deletedAt }
      : message,
  );

/** One reaction per member: a new emoji replaces theirs; null removes it. */
export const withReaction = (
  data: ThreadData | undefined,
  change: { message_id: string; user_id: string; emoji: string | null; at: string },
) =>
  mapMessages(data, (message) => {
    if (message.id !== change.message_id) return message;
    const others = message.reactions.filter((reaction) => reaction.user_id !== change.user_id);
    if (change.emoji === null) return { ...message, reactions: others };
    return {
      ...message,
      reactions: [
        ...others,
        {
          message_id: change.message_id,
          user_id: change.user_id,
          emoji: change.emoji,
          created_at: change.at,
        },
      ],
    };
  });

/** The other member's read watermark, moved forward by `read.updated`. */
export const withWatermark = (data: ThreadData | undefined, watermark: ReadWatermark) => {
  if (!data) return data;
  const [first, ...rest] = data.pages;
  if (!first) return data;
  return { ...data, pages: [{ ...first, read_watermark: watermark }, ...rest] };
};

export interface ReactionCount {
  emoji: string;
  count: number;
  mine: boolean;
}

/** A message's reactions by emoji, in the order first used, with whether one is the viewer's. */
export const reactionCounts = (reactions: readonly MessageReaction[], me: string | null) => {
  const counts = new Map<string, ReactionCount>();
  for (const reaction of reactions) {
    const known = counts.get(reaction.emoji) ?? { emoji: reaction.emoji, count: 0, mine: false };
    counts.set(reaction.emoji, {
      ...known,
      count: known.count + 1,
      mine: known.mine || reaction.user_id === me,
    });
  }
  return [...counts.values()];
};

/**
 * The id of the viewer's newest message when the other member has read it (Gold receipts, rule 12):
 * "Seen" shows under that one. Null without a watermark or when they have not caught up.
 */
export const seenMessageId = (
  messages: readonly Message[],
  watermark: ReadWatermark | null,
  me: string | null,
): string | null => {
  if (!watermark?.last_read_at || me === null) return null;
  const mine = messages.find((message) => message.sender_id === me && !message.deleted_at);
  if (!mine) return null;
  if (watermark.last_read_message_id === mine.id) return mine.id;
  return Date.parse(watermark.last_read_at) >= Date.parse(mine.created_at) ? mine.id : null;
};

/** The newest message sent by the other member or the server: what the read mark moves to. */
export const newestFromOthers = (messages: readonly Message[], me: string | null) =>
  messages.find((message) => message.sender_id !== me) ?? null;
