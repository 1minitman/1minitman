import {
  DISCOVERY_COUNT_CAP,
  DISCOVERY_COUNT_FLOOR,
  DISCOVERY_COUNT_STEP,
} from '@1minitman/contracts';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { checkAnswers, preferenceSetsFor, profileSetsFor, visibleAnswers } from '../domain/options';
import {
  answersCompleteLifestyle,
  LIFESTYLE_STEP,
  PREFERENCES_STEP,
} from '../domain/upgrade-steps';
import {
  checkPreferences,
  DEFAULT_PREFERENCES,
  type PreferencesDocument,
} from '../domain/preferences';
import type { CountQuery, PreferencesStore } from './preferences-ports';
import { strengthPlanOf } from './profile';

/**
 * Answers, partner preferences and the pool count (MOD-04-API-02, P-0385). TRX-068 as ruled
 * (TRX-202): a verified member may write premium sections, deal-breakers and the international
 * switch; they are stored, and used only while the entitlement is held.
 */
export interface PreferencesServiceDeps {
  store: PreferencesStore;
  entitlements: EntitlementResolver;
  /**
   * P-1155: after saved preferences, the member's cached deck lists are dropped (discovery's
   * `redisDeckInvalidation`). Never throws; absent, nothing to drop.
   */
  deckChanged?: (memberId: string) => Promise<void>;
}

export interface OwnAnswers {
  answers: Record<string, string[]>;
  profile_strength: number;
}

export interface DiscoveryCount {
  count: number;
  more: boolean;
  /** 1 to 4 matched: the number is withheld (the privacy floor, GAP-MOD07-44). */
  few: boolean;
  /** Only on a draft that names deal-breakers: counted before them (GAP-MOD07-45). */
  dealbreakers_applied?: false;
}

/**
 * A raw count as the API answers it, for both counts: capped at 999 with `more` (GAP-MOD04-09);
 * 1 to 4 withheld as `{count: 0, few: true}` (DISCOVERY_COUNT_FLOOR, GAP-MOD07-44); from the
 * floor up, rounded down to a multiple of DISCOVERY_COUNT_STEP, so two counts never tell a small
 * exact difference (review of #708).
 */
export const answeredCount = (counted: number): DiscoveryCount => {
  if (counted > DISCOVERY_COUNT_CAP) return { count: DISCOVERY_COUNT_CAP, more: true, few: false };
  if (counted > 0 && counted < DISCOVERY_COUNT_FLOOR) return { count: 0, more: false, few: true };
  const rounded = Math.floor(counted / DISCOVERY_COUNT_STEP) * DISCOVERY_COUNT_STEP;
  return { count: rounded, more: false, few: false };
};

const entitled = async (entitlements: EntitlementResolver, memberId: string) => {
  const resolved = await entitlements.resolve(memberId);
  const values: Record<string, unknown> = resolved?.entitlements ?? {};
  return {
    premiumSections: values['profile.premium_sections'] === true,
    international: values['discovery.international'] === true,
  };
};

export const createPreferencesService = (deps: PreferencesServiceDeps) => {
  /**
   * The pool's raw size, at most 1000, for `discoveryCount` and the candidate tests. Never answered
   * as it is: a route answers `discoveryCount`, which applies the cap and the privacy floor.
   */
  const poolSize = async (memberId: string, draft?: PreferencesDocument): Promise<number> => {
    const holds = await entitled(deps.entitlements, memberId);
    return deps.store.inTransaction(memberId, async (tx) => {
      let query: Omit<CountQuery, 'limit'>;
      if (draft) {
        const [catalogue, languages] = await Promise.all([
          tx.catalogue(),
          tx.knownLanguages(draft.languages),
        ]);
        // As a verified writer: an entitlement the member lacks narrows the count instead.
        const checked = checkPreferences(draft, catalogue, languages, { verified: true });
        // No deal-breakers for a draft (coordinator, 20 Dec 2026; GAP-MOD07-45): the guarded
        // dealbreaker_match_count() (0077) applies the member's SAVED deal-breakers, so a draft's
        // own could not be applied, and passing any would apply the saved ones instead. A
        // draft-aware definer needs its own security review.
        query = {
          preferences: checked.core,
          dealbreakers: [],
          international: draft.include_international && holds.international,
        };
      } else {
        const saved = (await tx.preferences()) ?? DEFAULT_PREFERENCES;
        const { options: _o, dealbreakers: _d, languages: _l, ...preferences } = saved;
        query = {
          preferences,
          dealbreakers: holds.premiumSections ? await tx.dealbreakerOptions() : [],
          international: saved.include_international && holds.international,
        };
      }
      return tx.countMatches({ ...query, limit: DISCOVERY_COUNT_CAP + 1 });
    });
  };

  return {
    /** `PUT /v1/me/answers`: replaces the named sets; recomputes profile strength (TRX-069). */
    async saveAnswers(memberId: string, input: Record<string, string[]>): Promise<OwnAnswers> {
      const plan = await strengthPlanOf(deps.entitlements, memberId);
      return deps.store.inTransaction(memberId, async (tx) => {
        const [catalogue, writer] = await Promise.all([tx.catalogue(), tx.writer()]);
        await tx.replaceAnswers(checkAnswers(input, catalogue, writer));
        // P1 (P-0877): a premium section answered completes the Premium flow's lifestyle step.
        if (answersCompleteLifestyle(input, catalogue))
          await tx.completeUpgradeSteps(LIFESTYLE_STEP);
        const strength = await tx.recomputeStrength(plan);
        return { answers: await tx.answers(), profile_strength: strength.score };
      });
    },

    /** `PUT /v1/me/preferences`: replaces the whole document. */
    async savePreferences(
      memberId: string,
      input: PreferencesDocument,
    ): Promise<PreferencesDocument> {
      const saved = await deps.store.inTransaction(memberId, async (tx) => {
        const [catalogue, languages, writer] = await Promise.all([
          tx.catalogue(),
          tx.knownLanguages(input.languages),
          tx.writer(),
        ]);
        await tx.writePreferences(checkPreferences(input, catalogue, languages, writer));
        // P3 (P-0877): saved preferences complete the Premium flow's preferences step.
        await tx.completeUpgradeSteps(PREFERENCES_STEP);
        return (await tx.preferences()) ?? DEFAULT_PREFERENCES;
      });
      await deps.deckChanged?.(memberId);
      return saved;
    },

    /** `GET /v1/me/preferences` (GAP-MOD07-44): what the PUT answers, or the defaults. */
    /** `GET /v1/me/preference-sets` (P-0779): the sections P3 asks about, for this member. */
    async preferenceSets(memberId: string) {
      return deps.store.inTransaction(memberId, async (tx) => {
        const [catalogue, writer] = await Promise.all([tx.catalogue(), tx.writer()]);
        return { items: preferenceSetsFor(catalogue, writer) };
      });
    },

    /** `GET /v1/me/profile-sets` (P-0925, GAP-MOD04-53): the sections P1, P2 and P4 ask about. */
    async profileSets(memberId: string) {
      return deps.store.inTransaction(memberId, async (tx) => {
        const [catalogue, writer] = await Promise.all([tx.catalogue(), tx.writer()]);
        return { items: profileSetsFor(catalogue, writer) };
      });
    },

    /**
     * `GET /v1/me/answers` (P-0925, GAP-MOD04-53): what the PUT answers, read only: the saved
     * answers (a consent-gated set only while its consent is held) and the stored strength.
     */
    async answers(memberId: string): Promise<OwnAnswers> {
      return deps.store.inTransaction(memberId, async (tx) => {
        const [catalogue, writer, answers, strength] = await Promise.all([
          tx.catalogue(),
          tx.writer(),
          tx.answers(),
          tx.storedStrength(),
        ]);
        return { answers: visibleAnswers(answers, catalogue, writer), profile_strength: strength };
      });
    },

    async preferences(memberId: string): Promise<PreferencesDocument> {
      return deps.store.inTransaction(
        memberId,
        async (tx) => (await tx.preferences()) ?? DEFAULT_PREFERENCES,
      );
    },

    /**
     * `GET /v1/discovery/count` (TRX-202) and, with `draft`, `POST /v1/discovery/count`
     * (GAP-MOD07-44): one count for both. Without a draft, the saved preferences or the defaults;
     * with one, the draft checked as the PUT checks it (422), nothing saved, and counted before
     * deal-breakers (`dealbreakers_applied: false` when it names any, GAP-MOD07-45). The saved
     * deal-breakers only with `profile.premium_sections`; international only with
     * `discovery.international`, a draft's ignored without it, never refused. The same candidate
     * count, then `answeredCount`.
     */
    async discoveryCount(memberId: string, draft?: PreferencesDocument): Promise<DiscoveryCount> {
      const answered = answeredCount(await poolSize(memberId, draft));
      // A draft naming deal-breakers is counted before them, and says so (GAP-MOD07-45).
      return draft && draft.dealbreakers.length > 0
        ? { ...answered, dealbreakers_applied: false }
        : answered;
    },

    poolSize,
  };
};

export type PreferencesService = ReturnType<typeof createPreferencesService>;
