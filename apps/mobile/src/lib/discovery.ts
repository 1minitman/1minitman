import {
  DeckSchema,
  MatchSummarySchema,
  ReactionResultSchema,
  SpecProfileSchema,
  ReactionUndoneSchema,
  type DECK_TABS,
  type REACTION_KINDS,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import { AppError } from './errors';
import { uuidv7 } from './id';
import { recordDropped } from './dropped-writes';
import { outbox as appOutbox, type Outbox } from './outbox';
import { photoUri } from './photo';

/**
 * D1 My Specs (MOD-07-MOB-01, P-0676): the deck and the reactions. Nearby and New are not
 * offered: their rules do not exist yet (GAP-MOD07-32, GAP-MOD07-33; the API answers 422).
 *
 * A reaction is sent at once with a client id made on the device. If no answer comes (no
 * connection, a timeout, a 5xx), it is kept in the outbox with that same id, so when it is sent
 * again the server's replay check (`client_id`) keeps it to one reaction, even when the first
 * try had reached it (P-0676, coordinator 18 Dec 2026).
 */

type DeckTab = (typeof DECK_TABS)[number];
export type ReactionKind = (typeof REACTION_KINDS)[number];
export type Deck = z.infer<typeof DeckSchema>;
export type SpecCard = Deck['cards'][number];
export type ReactionResult = z.infer<typeof ReactionResultSchema>;

/** The tabs D1 offers. */
export const OFFERED_TABS = ['for_you', 'international'] as const satisfies readonly DeckTab[];
export type OfferedTab = (typeof OFFERED_TABS)[number];
/** Where a reaction was made: a deck tab, or D7 Likes through D4 (P-0698). */
export type ReactionSurface = OfferedTab | 'likes';
export const REACTION_SURFACES: readonly ReactionSurface[] = [...OFFERED_TABS, 'likes'];

export const deckKey = (tab: OfferedTab) => ['discovery', 'deck', tab] as const;
export const REACTION_OUTBOX_KIND = 'discovery.reaction';

type Call = (
  path: string,
  init?: {
    body?: unknown;
    params?: { query?: Record<string, string>; path?: Record<string, string> };
  },
) => Promise<{ data?: unknown }>;
export interface DiscoveryClient {
  GET: Call;
  POST: Call;
}

export interface ReactionRequest {
  target_id: string;
  kind: ReactionKind;
  client_id: string;
  surface: ReactionSurface;
}

export interface DiscoveryCalls {
  deck: (tab: OfferedTab, cursor?: string) => Promise<Deck>;
  react: (request: ReactionRequest) => Promise<ReactionResult>;
  /** `POST /v1/reactions/undo`: inside the Pass's `undo_until` only. */
  undo: (targetId: string) => Promise<void>;
  /** `GET /v1/matches/{id}` (D5, P-0677): the match, the other member's card, the intro deadline. */
  match: (id: string) => Promise<MatchSummary>;
  /** `GET /v1/specs/{userId}` (D4, P-0678): the profile as the viewer's role may see it. */
  spec: (userId: string) => Promise<SpecProfile>;
  /** `POST /v1/specs/{userId}/hide`: out of My Specs; the member is not told (rule 22). */
  hide: (userId: string) => Promise<void>;
}

export type SpecProfile = z.infer<typeof SpecProfileSchema>;

export type MatchSummary = z.infer<typeof MatchSummarySchema>;

export const createDiscoveryCalls = (client: DiscoveryClient): DiscoveryCalls => ({
  deck: async (tab, cursor) =>
    parseResponse(
      DeckSchema,
      (
        await client.GET('/v1/discovery/deck', {
          params: { query: cursor ? { tab, cursor } : { tab } },
        })
      ).data,
    ),
  react: async (request) =>
    parseResponse(
      ReactionResultSchema,
      (await client.POST('/v1/reactions', { body: request })).data,
    ),
  match: async (id) =>
    parseResponse(
      MatchSummarySchema,
      (await client.GET('/v1/matches/{id}', { params: { path: { id } } })).data,
    ),
  spec: async (userId) =>
    parseResponse(
      SpecProfileSchema,
      (await client.GET('/v1/specs/{userId}', { params: { path: { userId } } })).data,
    ),
  hide: async (userId) => {
    await client.POST('/v1/specs/{userId}/hide', { params: { path: { userId } } });
  },
  undo: async (targetId) => {
    parseResponse(
      ReactionUndoneSchema,
      (await client.POST('/v1/reactions/undo', { body: { target_id: targetId } })).data,
    );
  },
});

export const discoveryCalls = createDiscoveryCalls(api as unknown as DiscoveryClient);

/** No answer came: sending again may succeed (the retry class `backoff`). */
const unanswered = (error: unknown) => !(error instanceof AppError) || error.retry === 'backoff';

export type ReactOutcome =
  { sent: true; result: ReactionResult } | { sent: false; queued: boolean };

/**
 * Sends a reaction now; with no answer, keeps it in the outbox under the same client id. A
 * refusal (the cap, an entitlement, a block) is thrown: the member must act on it.
 */
export const react = async (
  card: Pick<SpecCard, 'user_id'>,
  kind: ReactionKind,
  surface: ReactionSurface,
  deps: { calls?: DiscoveryCalls; outbox?: Outbox; id?: () => string } = {},
): Promise<ReactOutcome> => {
  const calls = deps.calls ?? discoveryCalls;
  const box = deps.outbox ?? appOutbox;
  const clientId = (deps.id ?? uuidv7)();
  try {
    return {
      sent: true,
      result: await calls.react({ target_id: card.user_id, kind, client_id: clientId, surface }),
    };
  } catch (thrown) {
    if (!unanswered(thrown)) throw thrown;
    const item = box.enqueue(
      REACTION_OUTBOX_KIND,
      { target_id: card.user_id, kind, surface },
      clientId,
    );
    return { sent: false, queued: item !== null };
  }
};

/** Sends kept reactions with their own id as the client id; called once at start-up. */
export const registerReactionSender = (
  box: Outbox = appOutbox,
  calls: DiscoveryCalls = discoveryCalls,
): (() => void) =>
  box.registerSender(REACTION_OUTBOX_KIND, {
    visible: true,
    // P-1013 (TRX-789) X5: a refused reaction (the cap, a block, an entitlement) is told.
    onDropped: recordDropped('reaction'),
    send: async (item) => {
      await calls.react({
        target_id: String(item.payload.target_id),
        kind: item.payload.kind as ReactionKind,
        surface: item.payload.surface as ReactionSurface,
        client_id: item.id,
      });
    },
  });

/** The whole hours and minutes until `until`, as D5's countdown reads: "23 h 41 min" (P-0677). */
export const timeLeft = (until: string, now: number): { hours: number; minutes: number } => {
  const left = Math.max(0, Date.parse(until) - now);
  return { hours: Math.floor(left / 3_600_000), minutes: Math.floor((left % 3_600_000) / 60_000) };
};

/**
 * The photo a deck card shows and the deck prefetches (P-1104, survey P-1097 item 3a): the
 * card size, else the photo's own URL. The same string for both, so a prefetched photo is the
 * one the card finds in the disk cache.
 */
export const deckPhoto = (card: Pick<SpecCard, 'photo_url' | 'photo_variants'>): string | null =>
  photoUri(card.photo_url, card.photo_variants, 'card');

/** How many cards after the one shown have their photo fetched ahead (P-1104). */
export const DECK_PREFETCH = 2;

/** The photos of the next cards, to fetch before they are swiped to (P-1104). */
export const nextDeckPhotos = (queue: readonly Pick<SpecCard, 'photo_url' | 'photo_variants'>[]) =>
  queue
    .slice(1, 1 + DECK_PREFETCH)
    .map(deckPhoto)
    .filter((url): url is string => url !== null);
