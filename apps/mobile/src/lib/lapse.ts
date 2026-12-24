import { LapseChoicesSchema, LapseChoicesViewSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import type { ConversationRow } from './chats';
import type { Me } from './settings';

/**
 * BL6 What to keep when the plan ends (MOD-10-MOB-04, P-0898). Only while a lapse is coming
 * (a Premium or Gold plan set to end, or in grace; 409 `illegal_state` otherwise): the role after
 * the lapse and its real limits (`GET /v1/me/lapse-choices`, P-0900), and the member's choice of
 * photos and clips (the main photo always kept) and open conversations within them
 * (`PUT /v1/me/lapse-choices`). Without a saved choice it starts from the defaults `billing.grace`
 * would apply (plan rule 11's recommendation: the lowest-position media, the most recently active
 * conversations).
 */

export type LapseView = z.infer<typeof LapseChoicesViewSchema>;
export type LapseLimits = LapseView['limits'];
export type LapseChoice = z.infer<typeof LapseChoicesSchema>;
type MediaSlot = Me['media'][number];

export const LAPSE_KEY = ['billing', 'lapse'] as const;

type Call = (path: string, init?: { body?: unknown }) => Promise<{ data?: unknown }>;
export interface LapseClient {
  GET: Call;
  PUT: Call;
}

export interface LapseCalls {
  view: () => Promise<LapseView>;
  save: (
    keptMediaIds: readonly string[],
    keptConversationIds: readonly string[],
  ) => Promise<LapseChoice>;
}

export const createLapseCalls = (client: LapseClient): LapseCalls => ({
  view: async () =>
    parseResponse(LapseChoicesViewSchema, (await client.GET('/v1/me/lapse-choices')).data),
  save: async (keptMediaIds, keptConversationIds) =>
    parseResponse(
      LapseChoicesSchema,
      (
        await client.PUT('/v1/me/lapse-choices', {
          body: {
            kept_media_ids: [...keptMediaIds],
            kept_conversation_ids: [...keptConversationIds],
          },
        })
      ).data,
    ),
});

export const lapseCalls = createLapseCalls(api as unknown as LapseClient);

/** The member's own photos and clips that can be kept: active ones, in position order. */
export const keepableMedia = (media: readonly MediaSlot[]) =>
  media
    .filter((slot) => (slot.kind === 'photo' || slot.kind === 'clip') && slot.status === 'active')
    .sort((a, b) => a.position - b.position);

/** The open conversations, most recently active first. */
export const openConversations = (rows: readonly ConversationRow[]) =>
  rows
    .filter((row) => row.state === 'open')
    .sort((a, b) => Date.parse(b.last_message_at ?? '0') - Date.parse(a.last_message_at ?? '0'));

const upTo = <T>(items: readonly T[], limit: number | null) =>
  limit === null ? [...items] : items.slice(0, Math.max(0, limit));

/**
 * What starts ticked: the saved choice when there is one, else the defaults: the main photo, then
 * photos and clips by position up to each limit, and the most recently active conversations up to
 * theirs.
 */
export const startingChoice = (
  view: LapseView,
  media: readonly MediaSlot[],
  conversations: readonly ConversationRow[],
): { media: string[]; conversations: string[] } => {
  if (view.choice) {
    return {
      media: [...view.choice.kept_media_ids],
      conversations: [...view.choice.kept_conversation_ids],
    };
  }
  const keepable = keepableMedia(media);
  const main = keepable.find((slot) => slot.is_main) ?? null;
  const photos = keepable.filter((slot) => slot.kind === 'photo' && !slot.is_main);
  const clips = keepable.filter((slot) => slot.kind === 'clip');
  const photoRoom = view.limits.photos === null ? null : view.limits.photos - (main ? 1 : 0);
  return {
    media: [
      ...(main ? [main.media_id] : []),
      ...upTo(photos, photoRoom).map((slot) => slot.media_id),
      ...upTo(clips, view.limits.clips).map((slot) => slot.media_id),
    ],
    conversations: upTo(openConversations(conversations), view.limits.conversations).map(
      (row) => row.conversation_id,
    ),
  };
};

/** How many of each are kept, and whether each fits its limit (null is no limit). */
export const lapseCounts = (
  limits: LapseLimits,
  media: readonly MediaSlot[],
  kept: { media: readonly string[]; conversations: readonly string[] },
) => {
  const keptSlots = keepableMedia(media).filter((slot) => kept.media.includes(slot.media_id));
  const photos = keptSlots.filter((slot) => slot.kind === 'photo').length;
  const clips = keptSlots.filter((slot) => slot.kind === 'clip').length;
  const conversations = kept.conversations.length;
  const fits = (n: number, limit: number | null) => limit === null || n <= limit;
  return {
    photos,
    clips,
    conversations,
    fits:
      fits(photos, limits.photos) &&
      fits(clips, limits.clips) &&
      fits(conversations, limits.conversations),
  };
};
