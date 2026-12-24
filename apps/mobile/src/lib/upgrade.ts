import {
  INTERNATIONAL_COUNTRIES_MAX,
  InternationalSchema,
  SafetyBriefingAckSchema,
  SAFETY_BRIEFING_CARDS,
  UpgradeViewSchema,
  type PLAN_VALUES,
  type UpgradePlan,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * MOD-10-MOB-02 (P-0915, TRX-690): P6 and GD6 "your plan is active", GD3 the cross-border safety
 * briefing. `GET /v1/upgrade?plan=` (P-0877) gives a flow's steps and, once the plan is held,
 * delivers the pending action once: that read completes it and the app performs it (client
 * hand-over). The app records no pending action of its own until D15 exists (coordinator,
 * 23 Dec 2026): a member must have chosen it at a visible upgrade step.
 */

export type UpgradeView = z.infer<typeof UpgradeViewSchema>;
export type SafetyBriefingAck = z.infer<typeof SafetyBriefingAckSchema>;
export type PendingActionSummary = NonNullable<UpgradeView['pending_action']>;
export type International = z.infer<typeof InternationalSchema>;
type Plan = (typeof PLAN_VALUES)[number];

/**
 * The briefing version GD3 confirms: the card copy the app ships (GAP-MOD10-107). Interim, in this
 * one place (coordinator, 23 Dec 2026): GAP-MOD10-45 stays open, since the version should come
 * from the server once the owner's briefing copy is final.
 */
export const SAFETY_BRIEFING_VERSION = 1;
export const BRIEFING_CARDS = SAFETY_BRIEFING_CARDS;

export const upgradeKey = (plan: UpgradePlan) => ['upgrade', plan] as const;
/** GD2's saved countries (`GET /v1/me/international`, P-0922; GAP-MOD10-112). */
export const INTERNATIONAL_KEY = ['me', 'international'] as const;

type Init = { params?: { query?: Record<string, string> }; body?: unknown };
type Call = (path: string, init?: Init) => Promise<{ data?: unknown }>;
export interface UpgradeClient {
  GET: Call;
  POST: Call;
  PUT: Call;
}

export interface UpgradeCalls {
  view: (plan: UpgradePlan) => Promise<UpgradeView>;
  acknowledgeBriefing: (cards: readonly number[]) => Promise<SafetyBriefingAck>;
  international: () => Promise<International>;
  saveInternational: (countries: readonly string[]) => Promise<International>;
}

export const createUpgradeCalls = (client: UpgradeClient): UpgradeCalls => ({
  view: async (plan) =>
    parseResponse(
      UpgradeViewSchema,
      (await client.GET('/v1/upgrade', { params: { query: { plan } } })).data,
    ),
  acknowledgeBriefing: async (cards) =>
    parseResponse(
      SafetyBriefingAckSchema,
      (
        await client.POST('/v1/me/safety-briefing/ack', {
          body: { cards_viewed: [...cards], briefing_version: SAFETY_BRIEFING_VERSION },
        })
      ).data,
    ),
  international: async () =>
    parseResponse(InternationalSchema, (await client.GET('/v1/me/international')).data),
  saveInternational: async (countries) =>
    parseResponse(
      InternationalSchema,
      (await client.PUT('/v1/me/international', { body: { countries: [...countries] } })).data,
    ),
});

export const upgradeCalls = createUpgradeCalls(api as unknown as UpgradeClient);

const RANK: Record<Plan, number> = { free: 0, premium: 1, gold: 2 };

/**
 * The paid plan just gained, when the plan rose to Premium or Gold; null otherwise (the first
 * reading, no change, or a step down). A sanction or another change of entitlements is not one.
 */
export const planGained = (before: Plan | null, after: Plan | null): UpgradePlan | null => {
  if (before === null || after === null || after === 'free') return null;
  return RANK[after] > RANK[before] ? after : null;
};

/** What the app does with a delivered pending action (TRX-068's kinds). */
export type Replay =
  | { kind: 'chat'; userId: string }
  | { kind: 'profile'; userId: string }
  | { kind: 'react'; userId: string; reaction: 'like' | 'somewhat' }
  | { kind: 'directSpec'; userId: string }
  | { kind: 'international' };

export const replayOf = (action: PendingActionSummary | null | undefined): Replay | null => {
  if (!action) return null;
  if (action.kind === 'go_international') return { kind: 'international' };
  const userId = action.target_user_id;
  if (!userId) return null;
  switch (action.kind) {
    case 'open_chat':
    case 'keep_talking':
      return { kind: 'chat', userId };
    case 'open_profile':
      return { kind: 'profile', userId };
    case 'like':
    case 'somewhat':
      return { kind: 'react', userId, reaction: action.kind };
    case 'direct_spec':
      return { kind: 'directSpec', userId };
    default:
      return null;
  }
};

/** GD3's confirm tick unlocks only once every card has been viewed (rule 21). */
export const allCardsViewed = (viewed: ReadonlySet<number>) =>
  BRIEFING_CARDS.every((card) => viewed.has(card));

/**
 * Whether D17 shows "Safety briefing": a Gold member, or one whose Gold flow lists that step (a
 * verified member; `GET /v1/upgrade` refuses the unverified with 403, and the row then stays
 * hidden).
 */
export const showsBriefingRow = (plan: Plan | undefined, gold: UpgradeView | undefined) =>
  plan === 'gold' || (gold?.steps.some((step) => step.step === 'safety_briefing') ?? false);

type Country = { allows_international: boolean; is_launch_market: boolean };

/**
 * Whether international discovery has anywhere to go (GD6; P-0916's config fields): a country is
 * open to it when it takes international members and is a launch market (coordinator's GD2 rule,
 * 23 Dec 2026). International means another country than the member's own, so at least two must
 * be open; with fewer (at launch only Nigeria, OD-09), GD6 reads "Opening soon" [DDR M32].
 */
export const internationalOpen = (countries: readonly Country[] | null | undefined) =>
  (countries ?? []).filter((country) => country.allows_international && country.is_launch_market)
    .length > 1;

/**
 * Whether D17 shows "International countries" (GD2): a Gold member, or one whose Gold flow lists
 * that step (a verified member, as for the briefing row).
 */
export const showsInternationalRow = (plan: Plan | undefined, gold: UpgradeView | undefined) =>
  plan === 'gold' || (gold?.steps.some((step) => step.step === 'international') ?? false);

type ConfigCountry = Country & { iso2: string; name_key: string };
export type InternationalRow = { iso2: string; nameKey: string; selectable: boolean };

/**
 * GD2's list (coordinator, 23 Dec 2026): only countries that take international members, never
 * the member's own (24 Dec 2026: international means somewhere else; the server refuses it too,
 * P-0938); one that is not a launch market yet reads "Opening soon" and cannot be chosen (the API
 * is not asked).
 */
export const internationalRows = (
  countries: readonly ConfigCountry[] | null | undefined,
  own: string | null | undefined,
): InternationalRow[] =>
  (countries ?? [])
    .filter((country) => country.allows_international && country.iso2 !== own)
    .map((country) => ({
      iso2: country.iso2,
      nameKey: country.name_key,
      selectable: country.is_launch_market,
    }));

/**
 * How many GD2 may hold: for a Gold member, Gold's `discovery.international_countries`, never
 * above the flow's own ceiling of 5 (rule 21). Below Gold (in the flow) the plan's own value is not
 * Gold's (Premium's is 0), so the ceiling applies (coordinator; P-0947, after P-0948's run showed
 * "up to 0").
 */
export const internationalCap = (value: unknown, plan: Plan | undefined) =>
  plan === 'gold' && typeof value === 'number' && value >= 0
    ? Math.min(value, INTERNATIONAL_COUNTRIES_MAX)
    : INTERNATIONAL_COUNTRIES_MAX;
