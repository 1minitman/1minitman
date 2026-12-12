import { DISCOVERY_COUNT_CAP } from '@1minitman/contracts';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { checkAnswers } from '../domain/options';
import {
  checkPreferences,
  DEFAULT_PREFERENCES,
  type PreferencesDocument,
} from '../domain/preferences';
import type { PreferencesStore } from './preferences-ports';
import { strengthPlanOf } from './profile';

/**
 * Answers, partner preferences and the pool count (MOD-04-API-02, P-0385). TRX-068 as ruled
 * (TRX-202): a verified member may write premium sections, deal-breakers and the international
 * switch; they are stored, and used only while the entitlement is held.
 */
export interface PreferencesServiceDeps {
  store: PreferencesStore;
  entitlements: EntitlementResolver;
}

export interface OwnAnswers {
  answers: Record<string, string[]>;
  profile_strength: number;
}

export interface DiscoveryCount {
  count: number;
  more: boolean;
}

const entitled = async (entitlements: EntitlementResolver, memberId: string) => {
  const resolved = await entitlements.resolve(memberId);
  const values: Record<string, unknown> = resolved?.entitlements ?? {};
  return {
    premiumSections: values['profile.premium_sections'] === true,
    international: values['discovery.international'] === true,
  };
};

export const createPreferencesService = (deps: PreferencesServiceDeps) => ({
  /** `PUT /v1/me/answers`: replaces the named sets; recomputes profile strength (TRX-069). */
  async saveAnswers(memberId: string, input: Record<string, string[]>): Promise<OwnAnswers> {
    const plan = await strengthPlanOf(deps.entitlements, memberId);
    return deps.store.inTransaction(memberId, async (tx) => {
      const [catalogue, writer] = await Promise.all([tx.catalogue(), tx.writer()]);
      await tx.replaceAnswers(checkAnswers(input, catalogue, writer));
      const strength = await tx.recomputeStrength(plan);
      return { answers: await tx.answers(), profile_strength: strength.score };
    });
  },

  /** `PUT /v1/me/preferences`: replaces the whole document. */
  async savePreferences(
    memberId: string,
    input: PreferencesDocument,
  ): Promise<PreferencesDocument> {
    return deps.store.inTransaction(memberId, async (tx) => {
      const [catalogue, languages, writer] = await Promise.all([
        tx.catalogue(),
        tx.knownLanguages(input.languages),
        tx.writer(),
      ]);
      await tx.writePreferences(checkPreferences(input, catalogue, languages, writer));
      return (await tx.preferences()) ?? DEFAULT_PREFERENCES;
    });
  },

  /**
   * `GET /v1/discovery/count` (TRX-202): the saved preferences, or the defaults; deal-breakers only
   * with `profile.premium_sections`, international only with `discovery.international`. Exact up to
   * 999, then `{count: 999, more: true}` (GAP-MOD04-09).
   */
  async discoveryCount(memberId: string): Promise<DiscoveryCount> {
    const holds = await entitled(deps.entitlements, memberId);
    const counted = await deps.store.inTransaction(memberId, async (tx) => {
      const saved = (await tx.preferences()) ?? DEFAULT_PREFERENCES;
      const { options: _o, dealbreakers: _d, languages: _l, ...preferences } = saved;
      return tx.countMatches({
        preferences,
        dealbreakers: holds.premiumSections ? await tx.dealbreakerOptions() : [],
        international: saved.include_international && holds.international,
        limit: DISCOVERY_COUNT_CAP + 1,
      });
    });
    return counted > DISCOVERY_COUNT_CAP
      ? { count: DISCOVERY_COUNT_CAP, more: true }
      : { count: counted, more: false };
  },
});

export type PreferencesService = ReturnType<typeof createPreferencesService>;
