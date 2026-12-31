import type {
  AuditChainRunSchema,
  AuditEntryDetailSchema,
  AuditEntrySchema,
} from '@1minitman/contracts';
import type { StatusForm, StatusTone } from '@1minitman/ui-web';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import type { ApiProblem } from './problem';
import { zoneOption } from './console-zone';

// The A07 reads (MOD-01-ADM-05a): pure helpers for the audit log, one row and the tamper check.
// Times are shown in the admin's own time zone with UTC beside them (GAP-MOD01-49).

export type AuditEntry = z.infer<typeof AuditEntrySchema>;
export type AuditDetail = z.infer<typeof AuditEntryDetailSchema>;
export type ChainRun = NonNullable<z.infer<typeof AuditChainRunSchema>>;
export type ActorKind = AuditEntry['actor_kind'];

export const ACTOR_KINDS = ['admin', 'system', 'member'] as const satisfies readonly ActorKind[];

/** The list's filters as the API takes them; each is optional, every one an exact match but `action`. */
export interface AuditFilters {
  admin_id?: string;
  actor_kind?: ActorKind;
  action?: string;
  target_type?: string;
  target_id?: string;
  permission_key?: string;
  approval_id?: string;
  has_reason?: 'true' | 'false';
  q?: string;
}
export type TextFilter =
  'action' | 'target_type' | 'target_id' | 'permission_key' | 'approval_id' | 'q';
export const TEXT_FILTERS = [
  'action',
  'target_type',
  'target_id',
  'permission_key',
  'approval_id',
  'q',
] as const satisfies readonly TextFilter[];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The API's bounds on a text filter: `action` is a prefix of at least 2 characters. */
const TEXT_MAX = 200;

/**
 * The typed filters, trimmed, with empty ones left out, and the error of each that the API
 * would refuse: an action prefix under 2 characters, an approval id that is not a UUID, or
 * anything over 200 characters.
 */
export const cleanFilters = (
  draft: Partial<Record<TextFilter, string>> & Omit<AuditFilters, TextFilter>,
) => {
  const filters: AuditFilters = {};
  const errors: Partial<Record<TextFilter, MessageKey>> = {};
  if (draft.admin_id) filters.admin_id = draft.admin_id;
  if (draft.actor_kind) filters.actor_kind = draft.actor_kind;
  if (draft.has_reason) filters.has_reason = draft.has_reason;
  for (const key of TEXT_FILTERS) {
    const value = draft[key]?.trim() ?? '';
    if (value === '') continue;
    if ([...value].length > TEXT_MAX) errors[key] = 'admin.audit.filter_too_long';
    else if (key === 'action' && [...value].length < 2)
      errors[key] = 'admin.audit.action_too_short';
    else if (key === 'approval_id' && !UUID.test(value))
      errors[key] = 'admin.audit.approval_id_bad';
    else filters[key] = value;
  }
  return { filters, errors };
};

/**
 * The words for a range the API refused (422 on `to`, `out_of_range`): with the limit it gives,
 * "Pick 31 days or fewer to search."; a range that ends before it starts says so.
 */
export const rangeRefusal = (problem: ApiProblem): string | undefined => {
  const onTo = problem.errors.some((error) => error.path === 'to');
  if (problem.status !== 422 || !onTo) return undefined;
  return problem.limit !== undefined
    ? t('admin.audit.range_too_wide', { days: problem.limit })
    : t('admin.audit.range_reversed');
};

/** Who did it: the admin's name, or "System" or "Member". */
export const actorText = (entry: Pick<AuditEntry, 'actor_kind' | 'admin_display_name'>) => {
  if (entry.actor_kind === 'admin') return entry.admin_display_name ?? t('admin.audit.actor_admin');
  return t(entry.actor_kind === 'system' ? 'admin.audit.actor_system' : 'admin.audit.actor_member');
};

/** "14 Nov 2026, 16:22:09" in a time zone (the console zone when unset, P-1349). */
export const timeIn = (iso: string, timeZone?: string) =>
  new Intl.DateTimeFormat('en-GB', {
    ...(timeZone ? { timeZone } : zoneOption()),
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));

/** The time as the admin reads it, and the same instant in UTC for the tooltip. */
export const auditTime = (iso: string, timeZone?: string) => ({
  local: timeIn(iso, timeZone),
  utc: `${timeIn(iso, 'UTC')} UTC`,
});

/** A hash as "sha256:4b1d…e92a"; the whole hash is copied, not this. */
export const shortHash = (hash: string) => `sha256:${hash.slice(0, 4)}…${hash.slice(-4)}`;

/** Where the target lives in the console, when that page exists (A07 "linked when the module exists"). */
export type AuditTargetLink =
  | { to: '/access/roles/$roleId'; params: { roleId: string } }
  | { to: '/access/approvals/$approvalId'; params: { approvalId: string } }
  | { to: '/access/grants' }
  | { to: '/access/sessions' };
export const auditTargetLink = ({
  target_type: type,
  target_id: id,
}: Pick<AuditEntry, 'target_type' | 'target_id'>): AuditTargetLink | null => {
  if (type === 'admin_role' && id) return { to: '/access/roles/$roleId', params: { roleId: id } };
  if (type === 'admin_approval' && id) {
    return { to: '/access/approvals/$approvalId', params: { approvalId: id } };
  }
  if (type === 'admin_user_role') return { to: '/access/grants' };
  if (type === 'admin_session') return { to: '/access/sessions' };
  return null;
};

/** The row's place in the latest finished check, as a badge with words. */
export const chainBadge = (
  status: AuditDetail['chain']['status'],
): { label: string; tone?: StatusTone; form?: StatusForm } => {
  if (status === 'verified') return { label: t('admin.audit.chain_verified'), tone: 'success' };
  if (status === 'broken') return { label: t('admin.audit.chain_broken'), tone: 'error' };
  return { label: t('admin.audit.chain_unchecked'), form: 'dashed' };
};

/** A check's result in words: OK, broken, failed to finish, or still running. */
export const runResult = (
  run: Pick<ChainRun, 'result' | 'finished_at'>,
): { label: string; tone?: StatusTone; form?: StatusForm } => {
  if (run.result === 'ok') return { label: t('admin.audit.run_ok'), tone: 'success' };
  if (run.result === 'broken') return { label: t('admin.audit.run_broken'), tone: 'error' };
  if (run.result === 'failed') return { label: t('admin.audit.run_failed'), tone: 'warning' };
  return { label: t('admin.audit.run_running'), form: 'dashed' };
};

/** A JSON value laid out for reading in the raw record. */
export const prettyJson = (value: unknown) => JSON.stringify(value, null, 2);

/** The query a list page sends: the range, the filters and the order. */
export const auditQuery = (
  range: { from: Date; to: Date },
  filters: AuditFilters,
  oldestFirst: boolean,
) => ({
  from: range.from.toISOString(),
  to: range.to.toISOString(),
  sort: oldestFirst ? ('created_at:asc' as const) : ('created_at:desc' as const),
  ...filters,
});

/** The presets the audit log offers: none longer than the API's 31-day search (rule 39). */
export const AUDIT_PRESETS = ['24h', 'today', '7d', '30d', 'this_month', 'custom'] as const;
export type AuditPreset = (typeof AUDIT_PRESETS)[number];

/** The audit log's URL: the range, the order and every filter, so a view can be shared. */
export interface AuditSearch extends Partial<Record<TextFilter, string>> {
  range?: AuditPreset;
  from?: string;
  to?: string;
  order?: 'asc';
  admin_id?: string;
  actor_kind?: ActorKind;
  has_reason?: 'true' | 'false';
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const text = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** Keeps only the URL parameters the page knows, in their known forms. */
export const auditSearch = (raw: Record<string, unknown>): AuditSearch => {
  const search: AuditSearch = {};
  const range = AUDIT_PRESETS.find((preset) => preset === raw.range);
  if (range === 'custom') {
    const from = text(raw.from);
    const to = text(raw.to);
    if (from && to && DAY.test(from) && DAY.test(to)) Object.assign(search, { range, from, to });
  } else if (range && range !== '24h') search.range = range;
  if (raw.order === 'asc') search.order = 'asc';
  const admin = text(raw.admin_id);
  if (admin && UUID.test(admin)) search.admin_id = admin;
  const actor = ACTOR_KINDS.find((kind) => kind === raw.actor_kind);
  if (actor) search.actor_kind = actor;
  if (raw.has_reason === 'true' || raw.has_reason === 'false') search.has_reason = raw.has_reason;
  for (const key of TEXT_FILTERS) {
    const value = text(raw[key]);
    if (value) search[key] = value;
  }
  return search;
};

/** The filters of a URL, without the range and order. */
export const searchFilters = ({ range: _r, from: _f, to: _t, order: _o, ...rest }: AuditSearch) =>
  rest;

/** The `audit.appended` event's data (TRX-121): a new row's id, action and time; nothing else. */
export interface AuditAppended {
  id: string;
  action: string;
  created_at: string;
}

/** The event's data, or undefined when it is not one. */
export const auditAppended = (raw: string): AuditAppended | undefined => {
  try {
    const body = JSON.parse(raw) as { data?: Record<string, unknown> } | null;
    const { id, action, created_at: createdAt } = body?.data ?? {};
    return typeof id === 'string' && typeof action === 'string' && typeof createdAt === 'string'
      ? { id, action, created_at: createdAt }
      : undefined;
  } catch {
    return undefined;
  }
};

/** "Follow live" is for super admins only (GAP-MOD01-50): the `super_admin` role, from `GET /me`. */
export const SUPER_ADMIN_ROLE = 'super_admin';
export const isSuperAdmin = (me: { roles: readonly { key: string }[] } | undefined) =>
  me?.roles.some((role) => role.key === SUPER_ADMIN_ROLE) ?? false;

// "Verify range now" ([ADM A07], TRX-181, MOD-01-ADM-followup-verify-range-now): a check of a
// few whole days in the admin's zone, filed by `POST /audit/chain-runs`. The longest span is the
// API's (`limit` on its 422), not the console's.

/** The permission that files a range check (super admins). */
export const VERIFY_CHAIN_PERMISSION = 'audit.verify_chain';

export type VerifyDraft = { from: string; to: string };
export type VerifyField = keyof VerifyDraft;

/** What stops the form: both days needed, and the last on or after the first. */
export const verifyErrors = (draft: VerifyDraft): Partial<Record<VerifyField, MessageKey>> => {
  const errors: Partial<Record<VerifyField, MessageKey>> = {};
  if (!draft.from) errors.from = 'admin.audit.verify_day_needed';
  if (!draft.to) errors.to = 'admin.audit.verify_day_needed';
  if (draft.from && draft.to && draft.to < draft.from) errors.to = 'admin.audit.range_reversed';
  return errors;
};

/** The request: the two whole days as instants, the end no later than now (the API refuses it). */
export const verifyBody = (range: { from: Date; to: Date }, now: Date) => ({
  from: range.from.toISOString(),
  to: new Date(Math.min(range.to.getTime(), now.getTime())).toISOString(),
});

/** The words for a refused range check: one already waiting, too long a period, not now. */
export const verifyRefusal = (problem: ApiProblem): string | undefined => {
  if (problem.reason === 'duplicate') return t('admin.audit.verify_waiting');
  if (problem.reason === 'illegal_state') return t('admin.audit.verify_unavailable');
  if (problem.status === 422 && problem.errors.some((error) => error.path === 'to')) {
    return problem.limit !== undefined
      ? t('admin.audit.verify_too_wide', { days: problem.limit })
      : t('admin.audit.verify_past_only');
  }
  return undefined;
};

/**
 * Whether the page should read the tamper check again: a range check is running, or one was asked
 * for and the latest range check is still the one seen when it was (`asked` is that run's id, or
 * null when there was none; undefined when nothing was asked).
 */
export const rangeRunAwaited = (
  run: Pick<ChainRun, 'id' | 'finished_at'> | null,
  asked: string | null | undefined,
) => {
  if (run !== null && run.finished_at === null) return true;
  if (asked === undefined) return false;
  return run === null || run.id === asked;
};
