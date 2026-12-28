// The cards served to a member on one local day (MOD-07 plan §3.1 Redis
// `feed:served:{user_id}:{local_date}`, §4.3 rule 13: no repeat within a day). The deck
// (MOD-07-API-02) adds what it serves; `POST /v1/reactions` accepts a reaction only to a card in
// the set (MOD-07-API-04, P-0430). Any other surface that shows a card a member can react to adds
// it here too, so there is one record of "this member was shown this person today".

/** `localDay` is `YYYY-MM-DD` in the member's local date (`memberLocalDay`). */
export interface ServedSet {
  /** Rejects when the store cannot answer: the caller fails closed (503). */
  has(memberId: string, targetId: string, localDay: string): Promise<boolean>;
  /**
   * P-1156: which of `targetIds` are in the set, in one round trip (the deck reads up to 50 at a
   * time). Rejects when the store cannot answer, as `has` does.
   */
  which(memberId: string, targetIds: readonly string[], localDay: string): Promise<Set<string>>;
  add(memberId: string, targetIds: string[], localDay: string): Promise<void>;
}

/** The local day before `localDay` (`YYYY-MM-DD`), by the calendar. */
export const previousDay = (localDay: string): string => {
  const date = new Date(`${localDay}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};
