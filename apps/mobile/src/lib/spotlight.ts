import { SpotlightOptOutSchema, SpotlightViewSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * MF6 Spotlight (MOD-07-MOB-09, P-0910): the member's live or next turn with its stats, and the
 * opt-out. Behind `spotlight.enabled` (404 `feature_disabled` while off); paid tiers only (403
 * `entitlement` for Free and Black Badge). When turns run is the owner's to set (`spotlight.peak_window`
 * and the turn length, GAP-MOD07-05, GAP-MOD07-29), so no time is shown (coordinator, 23 Dec 2026).
 */

export type SpotlightView = z.infer<typeof SpotlightViewSchema>;
export type SpotlightTurn = NonNullable<SpotlightView['turn']>;

export const SPOTLIGHT_KEY = ['spotlight'] as const;

type Call = (path: string, init?: { body?: unknown }) => Promise<{ data?: unknown }>;
export interface SpotlightClient {
  GET: Call;
  PUT: Call;
}

export interface SpotlightCalls {
  view: () => Promise<SpotlightView>;
  setOptOut: (optOut: boolean) => Promise<boolean>;
}

export const createSpotlightCalls = (client: SpotlightClient): SpotlightCalls => ({
  view: async () => parseResponse(SpotlightViewSchema, (await client.GET('/v1/spotlight')).data),
  setOptOut: async (optOut) =>
    parseResponse(
      SpotlightOptOutSchema,
      (await client.PUT('/v1/me/spotlight', { body: { opt_out: optOut } })).data,
    ).opt_out,
});

export const spotlightCalls = createSpotlightCalls(api as unknown as SpotlightClient);

/** What MF6 shows for a turn: live, the next one scheduled, or none planned. */
export const turnState = (turn: SpotlightTurn | null) =>
  turn?.status === 'live'
    ? ('live' as const)
    : turn?.status === 'scheduled'
      ? ('scheduled' as const)
      : ('none' as const);
