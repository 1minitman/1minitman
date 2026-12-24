import { GROUP_JOIN_RULES, type AdminGroupRowSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { LIMITS } from './rbac';

// Admin spec A18 `/engagement/groups` (MOD-12-ADM-01, P-0887; MOD-12 plan §4.1; TRX-369; coordinator
// rulings of 23 Dec 2026): the list's search and the actions each group's status offers. Pure:
// the page and its tests share it.

export type AdminGroupRow = z.infer<typeof AdminGroupRowSchema>;
export type GroupJoinRule = (typeof GROUP_JOIN_RULES)[number];

/** The list's tabs, by status; "Waiting for review" first (the API's default, oldest first). */
export const GROUP_TABS = ['pending_review', 'active', 'paused', 'removed'] as const;
export type GroupTab = (typeof GROUP_TABS)[number];

export interface GroupSearch {
  status?: GroupTab;
  city_id?: number;
  join_rule?: GroupJoinRule;
  has_reports?: boolean;
  q?: string;
}

/** The URL's search, checked: anything else is dropped. */
export const groupSearch = (raw: Record<string, unknown>): GroupSearch => {
  const search: GroupSearch = {};
  if (GROUP_TABS.includes(raw.status as GroupTab) && raw.status !== 'pending_review') {
    search.status = raw.status as GroupTab;
  }
  const city = Number(raw.city_id);
  if (Number.isInteger(city) && city > 0) search.city_id = city;
  if (GROUP_JOIN_RULES.includes(raw.join_rule as GroupJoinRule)) {
    search.join_rule = raw.join_rule as GroupJoinRule;
  }
  if (raw.has_reports === true || raw.has_reports === 'true') search.has_reports = true;
  if (typeof raw.q === 'string') {
    const q = raw.q.trim().slice(0, 40);
    if (q !== '') search.q = q;
  }
  return search;
};

/** The tab shown: the search's status, else "Waiting for review". */
export const groupTab = (search: GroupSearch): GroupTab => search.status ?? 'pending_review';

/** `GET /admin/v1/groups`'s query for this search and page. */
export const groupQuery = (search: GroupSearch, cursor?: string) => ({
  status: groupTab(search),
  ...(search.city_id !== undefined ? { city_id: search.city_id } : {}),
  ...(search.join_rule ? { join_rule: search.join_rule } : {}),
  ...(search.has_reports ? { has_reports: 'true' as const } : {}),
  ...(search.q ? { q: search.q } : {}),
  ...(cursor ? { cursor } : {}),
});

/** A filter other than the tab narrows the list (the empty state says so). */
export const isGroupFiltered = (search: GroupSearch) =>
  search.city_id !== undefined ||
  search.join_rule !== undefined ||
  search.has_reports === true ||
  search.q !== undefined;

/** The writes of A18's list (each `POST /groups/{id}/<action>` with a reason). */
export type GroupAction = 'approve' | 'pause' | 'resume' | 'remove' | 'dismiss-reports';

/**
 * The actions a group's status offers (TRX-369): approve a group waiting for review; pause an
 * active one and resume a paused one; remove any not removed. Keeping a group and dismissing its
 * reports is offered while the list shows groups with reports (the row has no count; the API
 * answers 409 when none is open).
 */
export const actionsFor = (row: Pick<AdminGroupRow, 'status'>, withReports: boolean) => {
  const actions: GroupAction[] = [];
  if (row.status === 'pending_review') actions.push('approve');
  if (row.status === 'active') actions.push('pause');
  if (row.status === 'paused') actions.push('resume');
  if (withReports && row.status !== 'removed' && row.status !== 'deleted') {
    actions.push('dismiss-reports');
  }
  if (row.status !== 'removed' && row.status !== 'deleted') actions.push('remove');
  return actions;
};

/**
 * "Ask the owner to rename" is shown on a group waiting for review or active, and stays disabled:
 * the note the owner reads is the owner's copy, and none exists yet (GAP-MOD12-51; coordinator,
 * 23 Dec 2026). No key is ever typed by hand.
 */
export const renameShown = (row: Pick<AdminGroupRow, 'status'>) =>
  row.status === 'pending_review' || row.status === 'active';

export const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

/** Removing is final: the dialog also asks for the confirming tick (coordinator, Q3). */
export const needsConfirmTick = (action: GroupAction) => action === 'remove';

/** The owner's tier ring from their member role (A18's Owner column: nickname, tier). */
export const ownerTier = (role: string): 'basic' | 'black-badge' | 'premium' | 'gold' =>
  role === 'SUPER'
    ? 'gold'
    : role === 'CLASSIC'
      ? 'premium'
      : role === 'ACTIVE'
        ? 'black-badge'
        : 'basic';
