import { DEFAULT_LOCALE, translate } from '@1minitman/i18n';
import type { StatusForm, StatusTone } from '@1minitman/ui-web';
import type { AdminApprovalDetailSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import type { Approval } from './rbac';

// The A06 reads (MOD-01-ADM-04a): pure helpers for the approvals list and a request's page.

export type ApprovalDetail = z.infer<typeof AdminApprovalDetailSchema>;
export type ApprovalStatus = Approval['status'];

/** The list's tabs, in the spec's order; "All" needs `approvals.read`. */
export const APPROVAL_TABS = ['waiting', 'mine', 'all'] as const;
export type ApprovalTab = (typeof APPROVAL_TABS)[number];
export const approvalTabs = (canReadAll: boolean): ApprovalTab[] =>
  APPROVAL_TABS.filter((tab) => tab !== 'all' || canReadAll);

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'executed',
  'cancelled',
  'failed',
] as const satisfies readonly ApprovalStatus[];

/** A catalogue message, or undefined when the catalogue has no such key. */
const known = (key: string): string | undefined =>
  translate(DEFAULT_LOCALE, key as MessageKey) as string | undefined;

/**
 * The action in words. Actions come from every module's executors, so one without a label yet
 * shows its own name (GAP-MOD01-47).
 */
export const actionLabel = (action: string) => known(`admin.approvals.action.${action}`) ?? action;

/** A changed field in words, or the field's own name (GAP-MOD01-47). */
export const fieldLabel = (field: string) => known(`admin.approvals.field.${field}`) ?? field;

/** What the request changes, in words, or the table's own name. */
export const targetLabel = (targetType: string) =>
  known(`admin.approvals.target.${targetType}`) ?? targetType;

/** The status as a badge: words always, a signal colour only where it needs attention. */
export const statusBadge = (
  status: ApprovalStatus,
): { label: string; tone?: StatusTone; form?: StatusForm } => {
  const label = t(`admin.approvals.badge.${status}`);
  if (status === 'executed') return { label, tone: 'success' };
  if (status === 'failed') return { label, tone: 'error' };
  if (status === 'pending') return { label, form: 'dashed' };
  if (status === 'approved') return { label, form: 'outline' };
  return { label, form: 'soft' };
};

/** A value as the diff shows it: text as it is, a list joined, anything else as JSON. */
export const valueText = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.length === 0 ? '' : value.join(', ');
  }
  return JSON.stringify(value);
};

export interface ChangeRow {
  path: string;
  field: string;
  before?: string;
  after?: string;
}

/**
 * "What will change": every field of the request's `after`, and any field only its `before`
 * has, in the order they first appear. A request that makes something new has no `before`.
 */
export const approvalChanges = (payload: {
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
}): ChangeRow[] => {
  const before = payload.before ?? {};
  const paths = [...new Set([...Object.keys(payload.after), ...Object.keys(before)])];
  return paths.map((path) => {
    const row: ChangeRow = { path, field: fieldLabel(path) };
    const was = valueText(before[path]);
    const will = valueText(payload.after[path]);
    if (was !== undefined) row.before = was;
    if (will !== undefined) row.after = will;
    return row;
  });
};

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The fields of the target that are no longer as the request saw them. Approving such a
 * request is refused (409 `approval_target_changed`). None when the target can't be read now.
 */
export const changedSince = (
  before: Record<string, unknown> | null,
  current: Record<string, unknown> | null,
): string[] => {
  if (!before || !current) return [];
  return Object.keys(before).filter((key) => !same(before[key], current[key]));
};

/** The reason cut to `max` characters (80 in the list), with an ellipsis when cut. */
export const reasonPreview = (reason: string, max = 80) => {
  const characters = [...reason];
  return characters.length <= max ? reason : `${characters.slice(0, max - 1).join('')}…`;
};

const RELATIVE: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];

/** "2 days ago", "40 minutes ago", "now": how long ago, in the largest whole unit. */
export const agoText = (iso: string, now = Date.now()) => {
  const elapsed = Math.max(0, now - Date.parse(iso));
  const format = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto' });
  for (const [unit, size] of RELATIVE) {
    if (elapsed >= size) return format.format(-Math.floor(elapsed / size), unit);
  }
  return format.format(0, 'second');
};

/** Where the target lives in the console, when it has a page there. */
export type TargetLink =
  { to: '/access/roles/$roleId'; params: { roleId: string } } | { to: '/access/grants' };
export const targetLink = ({
  target_type: type,
  target_id: id,
}: Pick<Approval, 'target_type' | 'target_id'>): TargetLink | null => {
  if (type === 'admin_role' && id) return { to: '/access/roles/$roleId', params: { roleId: id } };
  if (type === 'admin_user_role') return { to: '/access/grants' };
  return null;
};

// ---- The list's sort and filters (GAP-MOD01-45, GAP-MOD01-46) ----

/** The API's sorts; the console starts oldest first, as [ADM A06] and board A06a do. */
export const APPROVAL_SORTS = [
  'requested_at:asc',
  'requested_at:desc',
  'expires_at:asc',
  'expires_at:desc',
] as const;
export type ApprovalSort = (typeof APPROVAL_SORTS)[number];
export const DEFAULT_APPROVAL_SORT: ApprovalSort = 'requested_at:asc';

/** The sort as the table shows it: the column (the API's field) and the direction. */
export const sortColumn = (sort: ApprovalSort) => {
  const [columnId = 'requested_at', direction] = sort.split(':');
  return { columnId, direction: direction === 'desc' ? ('desc' as const) : ('asc' as const) };
};

/** A header click: the column's sort in that direction, if the API has it. */
export const sortFrom = (columnId: string, direction: 'asc' | 'desc'): ApprovalSort | undefined =>
  APPROVAL_SORTS.find((sort) => sort === `${columnId}:${direction}`);

/** The table caption for a sort ("oldest first"). */
export const sortCaption = (sort: ApprovalSort) => t(`admin.approvals.caption.${sort}`);

/**
 * The target types offered in the filter: those the catalogue names. A type without a label
 * shows its own name in the list and cannot be chosen until it has one (GAP-MOD01-47).
 */
export const APPROVAL_TARGET_TYPES = ['admin_role', 'admin_user_role', 'admin_user'] as const;

/** The day ranges offered; "any time" comes first. */
export const APPROVAL_RANGES = ['today', '7d', '30d', '90d', 'this_month', 'custom'] as const;
export type ApprovalRange = (typeof APPROVAL_RANGES)[number];

/** `/access/approvals` search parameters. Each filter is optional and combines with the tab. */
export interface ApprovalsSearch {
  tab?: ApprovalTab;
  sort?: ApprovalSort;
  status?: ApprovalStatus;
  permission_key?: string;
  requester_id?: string;
  target_type?: string;
  range?: ApprovalRange;
  /** Calendar dates (`YYYY-MM-DD`) for a custom range. */
  from?: string;
  to?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | undefined =>
  list.find((item) => item === value);

/** Reads the URL: anything outside the contract's bounds is dropped, never sent. */
export const approvalsSearch = (search: Record<string, unknown>): ApprovalsSearch => {
  const out: ApprovalsSearch = {};
  const tab = oneOf(APPROVAL_TABS, search.tab);
  if (tab) out.tab = tab;
  const sort = oneOf(APPROVAL_SORTS, search.sort);
  if (sort && sort !== DEFAULT_APPROVAL_SORT) out.sort = sort;
  const status = oneOf(APPROVAL_STATUSES, search.status);
  if (status) out.status = status;
  const permission = text(search.permission_key, 100);
  if (permission) out.permission_key = permission;
  if (typeof search.requester_id === 'string' && UUID.test(search.requester_id)) {
    out.requester_id = search.requester_id;
  }
  const target = text(search.target_type, 100);
  if (target) out.target_type = target;
  const range = oneOf(APPROVAL_RANGES, search.range);
  if (range === 'custom') {
    const from = typeof search.from === 'string' && DAY.test(search.from) ? search.from : '';
    const to = typeof search.to === 'string' && DAY.test(search.to) ? search.to : '';
    if (from && to && from <= to) Object.assign(out, { range, from, to });
  } else if (range) {
    out.range = range;
  }
  return out;
};

/** True when any filter other than the tab and the sort is set. */
export const isFiltered = (search: ApprovalsSearch) =>
  Boolean(
    search.status ||
    search.permission_key ||
    search.requester_id ||
    search.target_type ||
    search.range,
  );

/** The empty-list sentence for a tab. */
export const emptyText = (tab: ApprovalTab, filtered: boolean) =>
  filtered ? t('admin.approvals.empty_filtered') : t(`admin.approvals.empty_${tab}`);

/** The request page's state note: what happened to the request, or that it waits for another admin. */
export const stateNote = (
  approval: Pick<
    ApprovalDetail,
    'status' | 'requested_by' | 'approver_id' | 'decision_note' | 'execution_error'
  >,
  meId: string | undefined,
): { tone: 'info' | 'success' | 'warning' | 'error'; title: MessageKey; body?: string } | null => {
  switch (approval.status) {
    case 'pending':
      return approval.requested_by === meId
        ? { tone: 'info', title: 'admin.approvals.note_own' }
        : null;
    case 'executed':
      return { tone: 'success', title: 'admin.approvals.note_executed' };
    case 'failed':
      return {
        tone: 'error',
        title: 'admin.approvals.note_failed',
        ...(approval.execution_error ? { body: approval.execution_error } : {}),
      };
    case 'rejected':
      return {
        tone: 'warning',
        title: 'admin.approvals.note_rejected',
        ...(approval.decision_note ? { body: approval.decision_note } : {}),
      };
    case 'expired':
      return { tone: 'info', title: 'admin.approvals.note_expired' };
    case 'cancelled':
      return { tone: 'info', title: 'admin.approvals.note_cancelled' };
    case 'approved':
      return { tone: 'info', title: 'admin.approvals.note_approved' };
  }
};

/**
 * The request id and status of `approval.created` or `approval.decided` on the console's
 * stream, or null when the event is not one.
 */
export const approvalEvent = (raw: string): { id: string; status?: ApprovalStatus } | null => {
  try {
    const body = JSON.parse(raw) as { data?: { approval_id?: unknown; status?: unknown } };
    const id = body.data?.approval_id;
    if (typeof id !== 'string') return null;
    const status = body.data?.status;
    return (APPROVAL_STATUSES as readonly unknown[]).includes(status)
      ? { id, status: status as ApprovalStatus }
      : { id };
  } catch {
    return null;
  }
};

// ---- Deciding (MOD-01-ADM-04b) ----

/** A decision note: optional to approve, required to reject; 5 to 2,000 characters when given. */
export const NOTE = { min: 5, max: 2000 } as const;

/**
 * What the signed-in admin may do with a request, worked out from `GET /me` until the API says
 * (GAP-MOD01-44): scope and an executor's own bars are refused by the API when asked.
 * - `decide`: approve or reject a pending request; `retry`: approve a failed one again;
 * - `own`: the requester, who may cancel while it is pending;
 * - `other`: another admin is named to decide it;
 * - `missing`: a permission the admin lacks, named;
 * - `closed`: nothing is left to decide.
 */
export type DecisionView =
  | { kind: 'decide' | 'retry' }
  | { kind: 'own'; canCancel: boolean }
  | { kind: 'other'; approverId: string }
  | { kind: 'missing'; permission: string }
  | { kind: 'refused'; why: MessageKey }
  | { kind: 'closed' };

/**
 * What the signed-in admin may do with a request, from the API's `can_decide` and `refusal`
 * (GAP-MOD01-44): the API runs approve's own checks, so scope, the named approver and an
 * action that bars the reader are its answer, not a guess from `GET /me`.
 */
export const decisionView = (
  approval: Pick<
    ApprovalDetail,
    'status' | 'requested_by' | 'approver_id' | 'permission_key' | 'can_decide' | 'refusal'
  >,
  meId: string | undefined,
): DecisionView => {
  const open = approval.status === 'pending' || approval.status === 'failed';
  if (!open || meId === undefined) return { kind: 'closed' };
  if (approval.requested_by === meId) {
    return { kind: 'own', canCancel: approval.status === 'pending' };
  }
  if (approval.can_decide) return { kind: approval.status === 'pending' ? 'decide' : 'retry' };
  switch (approval.refusal?.reason) {
    case 'named_approver':
      return approval.approver_id
        ? { kind: 'other', approverId: approval.approver_id }
        : { kind: 'refused', why: 'admin.approvals.decides_not_eligible' };
    case 'permission':
      return {
        kind: 'missing',
        permission: approval.refusal.permission ?? approval.permission_key,
      };
    case 'scope':
      return { kind: 'refused', why: 'admin.approvals.decides_scope' };
    case 'not_pending':
      return { kind: 'closed' };
    default:
      return { kind: 'refused', why: 'admin.approvals.decides_not_eligible' };
  }
};

/** The note's error for a decision, if any: rejecting needs one; any note given is 5–2,000. */
export const noteError = (verb: 'approve' | 'reject', note: string): MessageKey | undefined => {
  const length = [...note.trim()].length;
  if (length === 0) return verb === 'reject' ? 'admin.approvals.note_required' : undefined;
  if (length < NOTE.min) return 'admin.approvals.note_too_short';
  if (length > NOTE.max) return 'admin.approvals.note_too_long';
  return undefined;
};

/** The body of an approval: the note trimmed, or none. */
export const approveBody = (note: string) => {
  const trimmed = note.trim();
  return trimmed ? { note: trimmed } : {};
};
