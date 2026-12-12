import { ProblemError } from '../../../platform/errors';
import { SPOTLIGHT_ENTITLEMENT, spotlightUpsell } from '../domain/spotlight';

// MOD-07-API-08 (P-0434): the member side of Spotlight. Both routes answer 404 `feature_disabled`
// while Spotlight is off for any reason (the flag, or `spotlight.peak_window` or
// `spotlight.turn_minutes` not set; GAP-MOD07-05, coordinator 12 Dec 2026). A turn already live
// when the switch goes off is still closed by the worker at its end, so a live row can outlast the
// switch by one turn; the member is shown Spotlight off meanwhile. Free tiers get 403
// `entitlement` with the upsell on both routes (coordinator). Opting out cancels nothing: the
// worker skips an opted-out member's next turn.

export interface SpotlightTurnView {
  id: string;
  status: string;
  starts_at: string;
  ends_at: string;
  impressions: number;
  likes_received: number;
  somewhats_received: number;
}

export interface SpotlightMember {
  turnsPerWeek: number;
  isVerified: boolean;
  optOut: boolean;
}

export interface SpotlightMemberStore {
  /** Why Spotlight is off now, or null when it is on (`spotlightConfig().off`). */
  off(memberId: string): Promise<string | null>;
  member(memberId: string): Promise<SpotlightMember | null>;
  /** The member's live turn, else the next scheduled one by `starts_at`, else null. */
  turn(memberId: string): Promise<SpotlightTurnView | null>;
  setOptOut(memberId: string, optOut: boolean): Promise<void>;
}

export const createSpotlightMember = (store: SpotlightMemberStore) => {
  const gate = async (memberId: string): Promise<SpotlightMember> => {
    if ((await store.off(memberId)) !== null) throw new ProblemError('feature_disabled');
    const member = await store.member(memberId);
    if (!member) throw new ProblemError('not_found');
    if (member.turnsPerWeek <= 0) {
      throw new ProblemError('entitlement', {
        entitlement: SPOTLIGHT_ENTITLEMENT,
        upsell: spotlightUpsell(member.isVerified),
      });
    }
    return member;
  };
  return {
    async view(memberId: string) {
      const member = await gate(memberId);
      return { turn: await store.turn(memberId), opt_out: member.optOut };
    },
    async setOptOut(memberId: string, optOut: boolean) {
      await gate(memberId);
      await store.setOptOut(memberId, optOut);
      return { opt_out: optOut };
    },
  };
};
export type SpotlightMemberService = ReturnType<typeof createSpotlightMember>;
