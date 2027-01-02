import {
  CONSENT_RECORD_KINDS,
  DATA_EXPORT_STATUSES,
  DELETION_STATUSES,
  PRIVACY_REQUEST_KINDS,
  PRIVACY_REQUEST_SOURCES,
  PRIVACY_REQUEST_STATUSES,
  LEGAL_HOLD_SCOPES,
  LEGAL_HOLD_STATUSES,
  type AdminLegalHoldSchema,
  type ConsentRecordKind,
  type DataExportStatus,
  type DeletionStatus,
  type PrivacyRequestKind,
  type PrivacyRequestStatus,
  type LegalHoldScope,
  type LegalHoldStatus,
} from '@1minitman/contracts';
import type { StatusForm, StatusTone } from '@1minitman/ui-web';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';

// A36's Legal holds tab (MOD-16-ADM-02, P-1376, TRX-1151; MOD-16 plan §3.2 A36, rules 19, 20 and
// 27; coordinator, 31 Dec 2026): pure helpers for the list, the hold's page and the three requests
// (place, release, new review date). Every write is an approval request; nothing changes until a
// second admin approves it. The scope id filter is never put in the URL, since it can be a member
// id (coordinator); the hold's reason is shown in full only on the hold's page.

export type LegalHold = z.infer<typeof AdminLegalHoldSchema>;
export { LEGAL_HOLD_SCOPES, LEGAL_HOLD_STATUSES };
export type { LegalHoldScope, LegalHoldStatus };

/** The permission the tab and every hold action need. */
export const LEGAL_HOLDS_PERMISSION = 'privacy.legal_holds';

/**
 * The page's tabs, in [ADM A36]'s order; only the built ones are listed. Legal holds is the
 * default (left out of the URL); P-1418 adds Deletions; P-1450 Exports, Consents, Retention and
 * Biometrics; P-1451 Requests.
 */
export const PRIVACY_TABS = [
  'requests',
  'exports',
  'deletions',
  'consents',
  'retention',
  'biometrics',
  'holds',
] as const;
export type PrivacyTab = (typeof PRIVACY_TABS)[number];

/**
 * The filters the URL may hold, each for its own tab: Legal holds' status, scope kind and "review
 * due" (never the scope id); Deletions' status (P-1418), under its own key so the two status
 * lists never mix.
 */
export interface PrivacySearch {
  tab?: PrivacyTab;
  status?: LegalHoldStatus;
  scope_kind?: LegalHoldScope;
  review_due?: true;
  deletion_status?: DeletionStatus;
  /** P-1450: Exports' status and Consents' kind, each under its own key. */
  export_status?: DataExportStatus;
  consent_kind?: ConsentRecordKind;
  /** P-1451: the Requests register's filters (never the member, which stays in the page). */
  request_status?: PrivacyRequestStatus;
  request_kind?: PrivacyRequestKind;
  request_source?: (typeof PRIVACY_REQUEST_SOURCES)[number];
  request_overdue?: true;
}

const oneOf = <T extends string>(list: readonly T[], value: unknown): T | undefined =>
  typeof value === 'string' && (list as readonly string[]).includes(value)
    ? (value as T)
    : undefined;

/** The validated search: unknown keys and values are dropped (and `scope_id` always is). */
export const privacySearch = (raw: Record<string, unknown>): PrivacySearch => {
  const tab = oneOf(PRIVACY_TABS, raw.tab);
  if (tab === 'deletions') {
    const deletionStatus = oneOf(DELETION_STATUSES, raw.deletion_status);
    return { tab, ...(deletionStatus ? { deletion_status: deletionStatus } : {}) };
  }
  if (tab === 'requests') {
    const status = oneOf(PRIVACY_REQUEST_STATUSES, raw.request_status);
    const kind = oneOf(PRIVACY_REQUEST_KINDS, raw.request_kind);
    const source = oneOf(PRIVACY_REQUEST_SOURCES, raw.request_source);
    const overdue = raw.request_overdue === true || raw.request_overdue === 'true';
    return {
      tab,
      ...(status ? { request_status: status } : {}),
      ...(kind ? { request_kind: kind } : {}),
      ...(source ? { request_source: source } : {}),
      ...(overdue ? { request_overdue: true as const } : {}),
    };
  }
  if (tab === 'exports') {
    const exportStatus = oneOf(DATA_EXPORT_STATUSES, raw.export_status);
    return { tab, ...(exportStatus ? { export_status: exportStatus } : {}) };
  }
  if (tab === 'consents') {
    const kind = oneOf(CONSENT_RECORD_KINDS, raw.consent_kind);
    return { tab, ...(kind ? { consent_kind: kind } : {}) };
  }
  if (tab === 'retention' || tab === 'biometrics') return { tab };
  const status = oneOf(LEGAL_HOLD_STATUSES, raw.status);
  const scopeKind = oneOf(LEGAL_HOLD_SCOPES, raw.scope_kind);
  const due = raw.review_due === true || raw.review_due === 'true';
  return {
    ...(status ? { status } : {}),
    ...(scopeKind ? { scope_kind: scopeKind } : {}),
    ...(due ? { review_due: true as const } : {}),
  };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value.trim());

/** The list's query: the URL's filters, the scope id held in the page, and the cursor. */
export const holdsQueryOf = (
  search: PrivacySearch,
  scopeId: string | undefined,
  cursor: string | undefined,
): Record<string, string> => ({
  ...(search.status ? { status: search.status } : {}),
  ...(search.scope_kind ? { scope_kind: search.scope_kind } : {}),
  ...(search.review_due ? { review_due: 'true' } : {}),
  ...(scopeId && isUuid(scopeId) ? { scope_id: scopeId.trim().toLowerCase() } : {}),
  ...(cursor ? { cursor } : {}),
});

export const scopeLabel = (scope: LegalHoldScope) =>
  t(`admin.legal_holds.scope_${scope}` as MessageKey);

export const statusLabel = (status: LegalHoldStatus) =>
  t(`admin.legal_holds.status_${status}` as MessageKey);

/**
 * The status as a badge: words always; a signal colour only where it needs attention. A placement
 * whose request expired undecided still protects its subject (fail-safe), and says so.
 */
export const holdBadge = (
  hold: Pick<LegalHold, 'status' | 'approval_expired'>,
): { label: string; tone?: StatusTone; form?: StatusForm } => {
  if (hold.status === 'pending_approval' && hold.approval_expired) {
    return { label: t('admin.legal_holds.status_approval_expired'), tone: 'warning' };
  }
  const label = statusLabel(hold.status);
  if (hold.status === 'live') return { label, tone: 'success' };
  if (hold.status === 'pending_approval') return { label, form: 'dashed' };
  return { label, form: 'soft' };
};

/** Whether the hold still protects its subject: waiting for approval, or live. */
export const protecting = (hold: Pick<LegalHold, 'status'>) =>
  hold.status === 'live' || hold.status === 'pending_approval';

/** A protecting hold whose review date has passed. */
export const reviewOverdue = (hold: Pick<LegalHold, 'status' | 'review_at'>, now = Date.now()) =>
  protecting(hold) && Date.parse(hold.review_at) <= now;

/**
 * What the admin may ask for on this hold: release a live hold, or a waiting one whose placement
 * request expired undecided (rule 27; coordinator, 20 Dec 2026); a new review date only for a live
 * hold (P-1322).
 */
export const holdActions = (
  hold: Pick<LegalHold, 'status' | 'approval_expired'>,
  canManage: boolean,
): { release: boolean; reviewDate: boolean } => ({
  release:
    canManage &&
    (hold.status === 'live' || (hold.status === 'pending_approval' && hold.approval_expired)),
  reviewDate: canManage && hold.status === 'live',
});

/** The reason in the list: its first line, cut at `max` characters. */
export const reasonPreview = (reason: string, max = 80) => {
  const line = reason.split('\n')[0]!.trim();
  return line.length > max || line !== reason.trim() ? `${line.slice(0, max).trimEnd()}…` : line;
};

export const REASON_MIN = 5;
export const REASON_MAX = 2000;
export const REFERENCE_MAX = 200;

export const reasonOk = (reason: string) => {
  const length = reason.trim().length;
  return length >= REASON_MIN && length <= REASON_MAX;
};

/** Today's date (UTC) as a date field holds it. */
export const todayText = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/** Tomorrow's date (UTC), the date field's earliest day. */
export const tomorrowText = (now = Date.now()) => todayText(now + 86_400_000);

/** A review date the field holds, as the API takes it: that day's start, UTC. */
export const reviewAtOf = (date: string) => `${date}T00:00:00Z`;

/** A review date must be a real day after today (rule 27; the API checks it again). */
export const reviewDateOk = (date: string, now = Date.now()) =>
  /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  !Number.isNaN(Date.parse(reviewAtOf(date))) &&
  new Date(reviewAtOf(date)).toISOString().slice(0, 10) === date &&
  date > todayText(now);

export interface PlaceDraft {
  scope_kind: LegalHoldScope;
  scope_id: string;
  reason: string;
  reference: string;
  review_date: string;
}

export type PlaceField = 'scope_id' | 'reason' | 'reference' | 'review_at';

export const emptyPlaceDraft = (): PlaceDraft => ({
  scope_kind: 'user',
  scope_id: '',
  reason: '',
  reference: '',
  review_date: '',
});

/** The fields the draft must fix before it is sent. */
export const placeProblems = (draft: PlaceDraft, now = Date.now()): PlaceField[] => [
  ...(isUuid(draft.scope_id) ? [] : (['scope_id'] as const)),
  ...(reasonOk(draft.reason) ? [] : (['reason'] as const)),
  ...(draft.reference.trim().length <= REFERENCE_MAX ? [] : (['reference'] as const)),
  ...(reviewDateOk(draft.review_date, now) ? [] : (['review_at'] as const)),
];

export const placeBody = (draft: PlaceDraft, approverId?: string) => ({
  scope_kind: draft.scope_kind,
  scope_id: draft.scope_id.trim().toLowerCase(),
  reason: draft.reason.trim(),
  ...(draft.reference.trim() ? { reference: draft.reference.trim() } : {}),
  review_at: reviewAtOf(draft.review_date),
  ...(approverId ? { approver_id: approverId } : {}),
});

export const releaseBody = (note: string, approverId?: string) => ({
  release: { note: note.trim() },
  ...(approverId ? { approver_id: approverId } : {}),
});

export const reviewDateBody = (date: string, reason: string, approverId?: string) => ({
  review_at: reviewAtOf(date),
  reason: reason.trim(),
  ...(approverId ? { approver_id: approverId } : {}),
});

/** A field the API refused, as the form names it (`review_at` is the date field). */
export const placeFieldOf = (path: string): PlaceField | undefined =>
  oneOf<PlaceField>(['scope_id', 'reason', 'reference', 'review_at'], path);
