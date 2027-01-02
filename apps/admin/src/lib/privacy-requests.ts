import type {
  AdminPrivacyRequestSchema,
  PrivacyRequestKind,
  PrivacyRequestStatus,
} from '@1minitman/contracts';
import type { SlaState, StatusForm, StatusTone } from '@1minitman/ui-web';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import type { PrivacySearch } from './legal-holds';

// A36's Requests tab (P-1451, TRX-1226; [ADM A36]; MOD-16 plan §3.2): the privacy request register
// with its statutory due dates. Read only here; the request page and its actions are P-1452. The
// requester's address is always masked (a full address is an audited reveal, GAP-MOD16-55), and a
// member filter stays in the page, never in the URL (as on Legal holds and Consents).

export type PrivacyRequest = z.infer<typeof AdminPrivacyRequestSchema>;

/** The statuses that still run against their due date. */
export const OPEN_REQUEST_STATUSES: readonly PrivacyRequestStatus[] = ['open', 'in_progress'];

/**
 * "Due soon" for a privacy request: the last 3 days before `due_at`. Statutory periods run in
 * weeks, so the console default of two hours (admin spec A01) would warn too late; 3 days is our
 * default, recorded in P-1451.
 */
export const REQUEST_DUE_SOON_MS = 3 * 24 * 60 * 60 * 1000;

/** The register's query: the URL's filters, the member held in the page, and the cursor. */
export const requestsQueryOf = (
  search: PrivacySearch,
  userId: string | undefined,
  cursor: string | undefined,
) => ({
  ...(search.request_status ? { status: search.request_status } : {}),
  ...(search.request_kind ? { kind: search.request_kind } : {}),
  ...(search.request_source ? { source: search.request_source } : {}),
  ...(search.request_overdue ? { overdue: 'true' } : {}),
  ...(userId ? { user_id: userId.trim().toLowerCase() } : {}),
  ...(cursor ? { cursor } : {}),
});

const STATUS_BADGE: Record<PrivacyRequestStatus, { tone: StatusTone; form: StatusForm }> = {
  open: { tone: 'neutral', form: 'solid' },
  in_progress: { tone: 'neutral', form: 'outline' },
  completed: { tone: 'success', form: 'outline' },
  rejected: { tone: 'neutral', form: 'soft' },
  withdrawn: { tone: 'neutral', form: 'soft' },
};

export const requestStatusBadge = (status: PrivacyRequestStatus) => ({
  ...STATUS_BADGE[status],
  label: t(`admin.privacy.request_status_${status}` as MessageKey),
});

export const requestKindLabel = (kind: PrivacyRequestKind) =>
  t(`admin.privacy.request_kind_${kind}` as MessageKey);

export const requestSourceLabel = (source: PrivacyRequest['source']) =>
  t(`admin.privacy.request_source_${source}` as MessageKey);

/**
 * The due timer's words in days once more than two days away or overdue ("12 days left",
 * "Overdue by 3 days"), else in hours and minutes ("Due in 20 h 5 min").
 */
export const requestSla = (state: SlaState, minutes: number) => {
  const days = Math.floor(minutes / (24 * 60));
  if (days >= 2) {
    return t(
      state === 'overdue' ? 'admin.privacy.sla_overdue_days' : 'admin.privacy.sla_days_left',
      {
        days,
      },
    );
  }
  const hours = Math.floor(minutes / 60);
  const time =
    hours > 0
      ? t('admin.common.duration_hours', { hours, minutes: minutes % 60 })
      : t('admin.common.duration_minutes', { minutes });
  return t(
    state === 'overdue'
      ? 'admin.privacy.sla_overdue'
      : state === 'due-soon'
        ? 'admin.privacy.sla_due_soon'
        : 'admin.privacy.sla_left',
    { time },
  );
};

// The request page (P-1452, TRX-1227; MOD-16 rules 21, 22, 29, 30; GAP-MOD16-45): what one request
// offers. Nothing on a closed request. "Complete" and "Reject" are not offered for
// `erase_sensitive` (the `sensitive.erase` job completes those); "Complete" waits for the
// requester's identity when the request was not made in the app (rule 22).

export interface RequestActions {
  /** Move to in progress, replace the notes, record the identity. */
  work: boolean;
  /** Offer "Identity confirmed" (not yet recorded, and the request was not made in the app). */
  identity: boolean;
  complete: boolean;
  /** Shown, but disabled until the identity is recorded (rule 22). */
  completeNeedsIdentity: boolean;
  reject: boolean;
  withdraw: boolean;
}

export const requestActions = (
  request: Pick<PrivacyRequest, 'status' | 'kind' | 'source' | 'identity_verified_at'>,
): RequestActions => {
  const open = OPEN_REQUEST_STATUSES.includes(request.status);
  const needsIdentity = request.source !== 'app' && request.identity_verified_at === null;
  const decidable = open && request.kind !== 'erase_sensitive';
  return {
    work: open,
    identity: open && needsIdentity,
    complete: decidable,
    completeNeedsIdentity: decidable && needsIdentity,
    reject: decidable,
    withdraw: open,
  };
};

/** The PATCH body: only what changes, with the reason every write takes. */
export const workBody = (
  request: Pick<PrivacyRequest, 'status' | 'notes'>,
  draft: { notes: string; identity: boolean; reason: string },
) => ({
  ...(request.status === 'open' ? { status: 'in_progress' as const } : {}),
  ...(draft.notes.trim() !== '' && draft.notes.trim() !== (request.notes ?? '').trim()
    ? { notes: draft.notes.trim() }
    : {}),
  ...(draft.identity ? { identity_verified: true as const } : {}),
  reason: draft.reason.trim(),
});

// P-1458 (TRX-1233): the request page's other work. "Start export" for an open `access` or
// `export` request naming a member (rulings Q2–Q4: no approval; held until the identity is
// recorded for a request not made in the app). "Rectify birth date" for an open `rectify`
// request of `birth_date` naming a member, with the identity recorded when not made in the app
// (rule 22) and evidence on its list (GAP-MOD16-58): an approval request under `privacy.rectify`
// (rule 28). The evidence list itself is whole in each PATCH (P-0759).

export interface RequestExtraActions {
  startExport: boolean;
  /** Offered to an admin holding `privacy.rectify`; disabled with `rectifyBlocker` until ready. */
  rectify: boolean;
  rectifyBlocker: 'identity' | 'evidence' | null;
  /** Evidence can be put on or taken off the list while the request is open. */
  editEvidence: boolean;
}

export const requestExtraActions = (
  request: Pick<
    PrivacyRequest,
    'status' | 'kind' | 'field' | 'source' | 'user_id' | 'identity_verified_at' | 'evidence_count'
  >,
  canRectify: boolean,
): RequestExtraActions => {
  const open = OPEN_REQUEST_STATUSES.includes(request.status);
  const member = request.user_id !== null;
  const rectify =
    canRectify && open && member && request.kind === 'rectify' && request.field === 'birth_date';
  const blocker = !rectify
    ? null
    : request.source !== 'app' && request.identity_verified_at === null
      ? 'identity'
      : request.evidence_count === 0
        ? 'evidence'
        : null;
  return {
    startExport: open && member && (request.kind === 'access' || request.kind === 'export'),
    rectify,
    rectifyBlocker: blocker,
    editEvidence: open,
  };
};

/** The evidence list after putting one file on it or taking it off, in upload order. */
export const evidenceListWith = (
  files: readonly { id: string; listed: boolean }[],
  id: string,
  listed: boolean,
) => files.filter((file) => (file.id === id ? listed : file.listed)).map((file) => file.id);

/** A date the birth-date field accepts: YYYY-MM-DD, after 1900 and not in the future. */
export const birthDateOk = (value: string, now = Date.now()) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  // A day the calendar has (some engines roll 2001-02-30 on to 2 March).
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value) return false;
  return value > '1900-12-31' && time <= now;
};
