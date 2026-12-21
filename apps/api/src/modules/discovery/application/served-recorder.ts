import type { ServedSet } from './served-set';

// GAP-MOD07-20 (P-0775, TRX-550; coordinator, 12 Dec 2026, confirmed 21 Dec 2026): every surface
// that shows a member a card they can react to adds it to the served set, so a reaction from it is
// accepted (§4.3 rule 13). The deck adds its own pages; this records what the likes list (D7, a
// received like shown with its identity) and the spec profile (D4) show. Spotlight joins when its
// member feed exists. Showing spends no quota: the daily cap is spent by the reaction
// (`spend_spec_view()`, rule 10), whatever the surface.
//
// A failed add never fails the read: the member still sees the page, and a reaction to a card the
// set missed is refused (404) as before, so nothing is let through.

export interface ServedRecorder {
  record(memberId: string, targetIds: readonly string[]): Promise<void>;
}

export const createServedRecorder = (deps: {
  served: ServedSet;
  /** The member's local day, as the deck and the reaction route read it (`memberLocalDay`). */
  localDay: (memberId: string) => Promise<string>;
  onError?: (error: unknown) => void;
}): ServedRecorder => ({
  async record(memberId, targetIds) {
    const ids = [...new Set(targetIds)].filter((id) => id !== memberId);
    if (ids.length === 0) return;
    try {
      await deps.served.add(memberId, ids, await deps.localDay(memberId));
    } catch (error) {
      deps.onError?.(error);
    }
  },
});
