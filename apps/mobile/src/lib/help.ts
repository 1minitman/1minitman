import {
  HelpArticlePageSchema,
  HelpArticleSchema,
  type HelpArticleSummarySchema,
  HelpCategoriesSchema,
  type HelpCategorySchema,
} from '@1minitman/contracts';
import type { Locale } from '@1minitman/i18n';
import { z } from 'zod';
import { api, parseResponse } from './api';
import { appInfo } from './app-info';
import { useNetworkStore } from './network';
import { recordDropped } from './dropped-writes';
import { outbox as appOutbox, type Outbox } from './outbox';
import { defineKey, kv } from './storage/kv';

/**
 * Help & feedback (MOD-14-MOB-01 and 02, P-0718, TRX-498): H1's topics, search and popular
 * articles, H1A's article and its "Was this helpful?" vote, and H1's feedback. The vote and the
 * feedback go through the outbox, so they are sent once even offline (the feedback's `client_id`
 * is the outbox item's id).
 */

export type HelpArticle = z.infer<typeof HelpArticleSchema>;
export type HelpArticleSummary = z.infer<typeof HelpArticleSummarySchema>;
export type HelpCategory = z.infer<typeof HelpCategorySchema>;

export const HELP_KEY = ['help'] as const;
export const FEEDBACK_KIND = 'feedback';
export const VOTE_KIND = 'help_vote';
export const FEEDBACK_MAX = 500;

export interface HelpCalls {
  categories: (locale: Locale) => Promise<HelpCategory[]>;
  articles: (query: {
    locale: Locale;
    q?: string;
    category?: string;
    popular?: boolean;
  }) => Promise<HelpArticleSummary[]>;
  article: (slug: string, locale: Locale) => Promise<HelpArticle>;
  vote: (slug: string, locale: Locale, helpful: boolean, openedChat?: boolean) => Promise<void>;
  feedback: (body: {
    client_id: string;
    rating: number;
    text?: string;
    screen_code: string;
    platform?: 'ios' | 'android';
    app_version: string;
  }) => Promise<void>;
}

type HelpCall = (
  path: string,
  init?: {
    params?: { path?: Record<string, string>; query?: Record<string, string> };
    body?: unknown;
  },
) => Promise<{ data?: unknown }>;
export interface HelpClient {
  GET: HelpCall;
  POST: HelpCall;
}

export const createHelpCalls = (client: HelpClient): HelpCalls => ({
  categories: async (locale) =>
    parseResponse(
      HelpCategoriesSchema,
      (await client.GET('/v1/help/categories', { params: { query: { locale } } })).data,
    ).items,
  articles: async ({ locale, q, category, popular }) =>
    parseResponse(
      HelpArticlePageSchema,
      (
        await client.GET('/v1/help/articles', {
          params: {
            query: {
              locale,
              ...(q ? { q } : {}),
              ...(category ? { category } : {}),
              ...(popular ? { popular: 'true' } : {}),
            },
          },
        })
      ).data,
    ).items,
  article: async (slug, locale) =>
    parseResponse(
      HelpArticleSchema,
      (
        await client.GET('/v1/help/articles/{slug}', {
          params: { path: { slug }, query: { locale } },
        })
      ).data,
    ),
  vote: async (slug, locale, helpful, openedChat = false) => {
    await client.POST('/v1/help/articles/{slug}/vote', {
      params: { path: { slug }, query: { locale } },
      body: { helpful, opened_chat: openedChat },
    });
  },
  feedback: async (body) => {
    await client.POST('/v1/feedback', { body });
  },
});

export const helpCalls = createHelpCalls(api as unknown as HelpClient);

/** Sends what is queued now when the phone is online; otherwise reconnecting sends it. */
const sendSoon = (box: Outbox) => {
  if (useNetworkStore.getState().online !== false) void box.flush().catch(() => undefined);
};

/** The articles this device has voted on: one vote per article per device (coordinator ruling). */
const VotedSchema = z.array(z.string()).max(200);
export const HELP_VOTED_KEY = defineKey('help.voted.v1', VotedSchema, []);

export const hasVoted = (slug: string) => kv.get(HELP_VOTED_KEY).includes(slug);

/** Queues the vote (sent at once when online) and remembers it; false if already voted. */
export const voteOnce = (
  slug: string,
  locale: Locale,
  helpful: boolean,
  box: Outbox = appOutbox,
): boolean => {
  if (hasVoted(slug)) return false;
  if (box.enqueue(VOTE_KIND, { slug, locale, helpful }) === null) return false;
  kv.set(HELP_VOTED_KEY, [...kv.get(HELP_VOTED_KEY), slug].slice(-200));
  sendSoon(box);
  return true;
};

/**
 * H1A's "No → Chat with us" (P-1193, TRX-967): after "No", the member opened the chat. Sent as the
 * same "No" again with `opened_chat` true; the API keeps the standing vote and its counts and only
 * marks that the chat was opened (`cast_help_vote`).
 */
export const queueOpenedChat = (slug: string, locale: Locale, box: Outbox = appOutbox): boolean => {
  if (box.enqueue(VOTE_KIND, { slug, locale, helpful: false, opened_chat: true }) === null) {
    return false;
  }
  sendSoon(box);
  return true;
};

/** Queues feedback from H1; null when there is no member to send it as. */
export const queueFeedback = (rating: number, text: string, box: Outbox = appOutbox) => {
  const item = box.enqueue(FEEDBACK_KIND, { rating, text: text.trim() });
  if (item) sendSoon(box);
  return item;
};

/** The outbox senders for the vote and the feedback, registered by the app's providers. */
export const registerHelpSenders = (box: Outbox = appOutbox, calls: HelpCalls = helpCalls) => {
  const stopVote = box.registerSender(VOTE_KIND, {
    send: async (item) => {
      await calls.vote(
        String(item.payload.slug),
        item.payload.locale as Locale,
        Boolean(item.payload.helpful),
        item.payload.opened_chat === true,
      );
    },
  });
  const stopFeedback = box.registerSender(FEEDBACK_KIND, {
    visible: true,
    // P-1013 (TRX-789) X5: "Sent" showed when it was queued; a refusal is told.
    onDropped: recordDropped('feedback'),
    send: async (item) => {
      const text = String(item.payload.text ?? '');
      await calls.feedback({
        client_id: item.id,
        rating: Number(item.payload.rating),
        ...(text ? { text } : {}),
        screen_code: 'H1',
        ...(appInfo.platform ? { platform: appInfo.platform } : {}),
        app_version: appInfo.version,
      });
    },
  });
  return () => {
    stopVote();
    stopFeedback();
  };
};
