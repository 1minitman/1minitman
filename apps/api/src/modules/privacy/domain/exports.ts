import type { DataExportStatus, ProblemCode } from '@1minitman/contracts';

/*
 * The member data export and A36 Exports (MOD-16-API-03; MOD-16 plan rules 11 and 12; TRX-063;
 * TRX-411; coordinator rulings of 16 Dec 2026, Q1–Q7). Pure rules only. The file is built, linked
 * by N27 and purged by MOD-16-WRK-01; nothing here builds it.
 */

/** The privacy request kinds an export answers (`privacy_request_t`; ruling Q2). */
export const EXPORTABLE_REQUEST_KINDS = ['access', 'export'] as const;

/**
 * `privacy_requests.source` values whose requester is not signed in, so the export waits for
 * their identity (`identity_verified_at`) as `held` (TRX-063, GAP-MOD16-07).
 */
export const IDENTITY_CHECKED_SOURCES = ['web_form', 'email'] as const;

/** `privacy.requests`: the A36 permission (global only, step-up per its seed). */
export const EXPORTS_PERMISSION = 'privacy.requests';

/** The audit actions of A36 Exports (plan §4.1 admin table). */
export const EXPORT_CREATE_ACTION = 'privacy.export.create';
export const EXPORT_RETRY_ACTION = 'privacy.export.retry';

/**
 * Ruling Q2 and TRX-063: an admin-created export waits as `held` while a request from the web form
 * or e-mail has no confirmed identity; otherwise it is `requested`. A legal hold plays no part.
 */
export const createdStatus = (request: {
  source: string;
  identityVerifiedAt: Date | null;
}): Extract<DataExportStatus, 'held' | 'requested'> =>
  (IDENTITY_CHECKED_SOURCES as readonly string[]).includes(request.source) &&
  request.identityVerifiedAt === null
    ? 'held'
    : 'requested';

/**
 * `privacy_requests.status` values of a request that is over (`ck_privacy_requests_status`: `open`,
 * `in_progress`, `completed`, `rejected`, `withdrawn`). The coordinator's "closed" is `completed`,
 * "rejected" is `rejected` (ruling, 16 Dec 2026); `withdrawn` came with 0220 (P-0758,
 * GAP-MOD16-45: the requester withdrew).
 */
export const CLOSED_REQUEST_STATUSES = ['completed', 'rejected', 'withdrawn'] as const;

/** Why a privacy request cannot have an export (ruling Q3), or null when it can. */
export const exportRefusal = (request: {
  kind: string;
  userId: string | null;
  status: string;
}): string | null => {
  if (!(EXPORTABLE_REQUEST_KINDS as readonly string[]).includes(request.kind)) {
    return 'Only an access or export request has a data export.';
  }
  if ((CLOSED_REQUEST_STATUSES as readonly string[]).includes(request.status)) {
    return 'The request is closed.';
  }
  if (request.userId === null) return 'The request names no member account to export.';
  return null;
};

/** What a download link needs of the member's latest export. */
export interface LinkableExport {
  status: DataExportStatus;
  storageKey: string | null;
  linkExpiresAt: Date | null;
}

export type LinkDecision =
  | { ok: true; seconds: number; storageKey: string }
  | { ok: false; code: Extract<ProblemCode, 'illegal_state' | 'expired'> };

/**
 * Ruling Q1: a link only for a ready export, signed for min(`cap`, the whole seconds left until
 * `link_expires_at`), so it never outlives the file's link. Past its link (or already `expired`):
 * `expired`; any other state, or a ready row with no key or link time: `illegal_state`.
 */
export const linkDecision = (row: LinkableExport, now: Date, cap: number): LinkDecision => {
  if (row.status === 'expired') return { ok: false, code: 'expired' };
  if (row.status !== 'ready' || !row.storageKey || !row.linkExpiresAt) {
    return { ok: false, code: 'illegal_state' };
  }
  const left = Math.floor((row.linkExpiresAt.getTime() - now.getTime()) / 1000);
  if (left < 1) return { ok: false, code: 'expired' };
  return { ok: true, seconds: Math.min(cap, left), storageKey: row.storageKey };
};

/** Whole seconds until `next` (at least 1): the `retry_after_seconds` of a same-day refusal. */
export const secondsUntil = (next: Date, now: Date): number =>
  Math.max(1, Math.ceil((next.getTime() - now.getTime()) / 1000));

/**
 * The refusal `record_export_download()` (migration 0197) raised, as the API answers it: SQLSTATE
 * 55000 with HINT `expired` is 410 `expired`, with HINT `not_ready` 409 `illegal_state`; P0002
 * (no such export of the member) 404. Anything else is not a refusal (null).
 */
export const downloadRefusal = (error: unknown): ProblemCode | null => {
  for (
    let e = error as { code?: unknown; hint?: unknown; cause?: unknown } | undefined;
    e;
    e = e.cause as never
  ) {
    if (e.code === '55000') return e.hint === 'expired' ? 'expired' : 'illegal_state';
    if (e.code === 'P0002') return 'not_found';
  }
  return null;
};
