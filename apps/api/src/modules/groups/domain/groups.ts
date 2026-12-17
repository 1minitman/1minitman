// Groups reads (MOD-12-API-02, P-0534; MOD-12 plan §4.1, §4.3 rules 1, 6, 8, 19, 23; TRX-321).

/** Rule 1: with this flag off every Groups route answers 404 `feature_disabled`. */
export const GROUPS_ENABLED_FLAG = 'groups.enabled';

/** A page of the list: 20, as chat's (GAP-MOD12-23, decided 15 Dec 2026). */
export const GROUPS_PAGE_SIZE = 20;

/**
 * How `GET /v1/groups` reads, by the query (each mode one index of 0001):
 *   mine    the caller's active memberships, newest first              (idx_group_members_user)
 *   near    nearest first from the caller's stored location            (idx_groups_discover)
 *   search  names and descriptions matching `q`                        (idx_groups_search)
 *   topic   one topic, in the caller's city                            (idx_groups_topic)
 *   browse  the caller's city, largest first; every city without one   (idx_groups_city)
 * `topic` also narrows `near` and `search`.
 */
export type GroupListMode = 'mine' | 'near' | 'search' | 'topic' | 'browse';

export interface GroupListQuery {
  near?: boolean | undefined;
  q?: string | undefined;
  topic?: string | undefined;
  mine?: boolean | undefined;
  cursor?: string | undefined;
}

export const listModeOf = (query: GroupListQuery): GroupListMode => {
  if (query.mine) return 'mine';
  if (query.near) return 'near';
  if (query.q) return 'search';
  if (query.topic) return 'topic';
  return 'browse';
};

/** Distance in kilometres, one decimal (api-coordinator, 15 Dec 2026). */
export const kilometres = (metres: number): number => Math.round(metres / 100) / 10;
