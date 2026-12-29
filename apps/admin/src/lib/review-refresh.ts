import {
  type AdminMe,
  ADMIN_CASE_CLAIMED,
  ADMIN_CASE_UPDATED,
  ADMIN_QUEUE_COUNTS,
  AdminCaseClaimedDataSchema,
  AdminCaseUpdatedDataSchema,
  AdminQueueCountsDataSchema,
} from '@1minitman/contracts';

// P-1247 (TRX-1021): what A14's case and report pages and A13's media queue read again on the
// admin stream's case events. Since P-1236 the stream sends each admin the events for the rows
// their reads show, in any scope. P-1248 (TRX-1022): a new case or upload is announced too
// (`queue.counts` from migration 0347 through the worker), so while the stream is live the lists
// keep only a slow safety poll, for a notification lost in a reconnect.

/** The stream events the review pages read again on. */
export const REVIEW_STREAM_EVENTS = [ADMIN_CASE_CLAIMED, ADMIN_CASE_UPDATED, ADMIN_QUEUE_COUNTS];

/** A14's queues (the API's safety case kinds): the case queue and, for `report`, the reports. */
export const SAFETY_QUEUES: readonly string[] = [
  'report',
  'safety_escalation',
  'abuse_rule_hit',
  'payment_risk',
];

/** A13's queues: media and face-match review, and the prompts tab. */
export const MEDIA_QUEUES: readonly string[] = ['media_review', 'face_mismatch_review', 'prompts'];

/** What one event asks a review page to read again. */
export interface ReviewRefresh {
  /** `safety` for A14's queues, `media` for A13's. */
  desk: 'safety' | 'media';
  queue: string;
  caseIds: string[];
  /** A13's item, when the event names it. */
  mediaId: string | null;
}

const deskOf = (queue: string): ReviewRefresh['desk'] | undefined =>
  SAFETY_QUEUES.includes(queue) ? 'safety' : MEDIA_QUEUES.includes(queue) ? 'media' : undefined;

/**
 * The refresh a stream message asks for, or undefined for one that is malformed or for another
 * queue (the support inbox's `queue.counts`, badges).
 */
export const reviewRefreshOf = (type: string, raw: string): ReviewRefresh | undefined => {
  let data: unknown;
  try {
    data = (JSON.parse(raw) as { data?: unknown } | null)?.data;
  } catch {
    return undefined;
  }
  const parsed =
    type === ADMIN_CASE_CLAIMED
      ? AdminCaseClaimedDataSchema.safeParse(data)
      : type === ADMIN_CASE_UPDATED
        ? AdminCaseUpdatedDataSchema.safeParse(data)
        : type === ADMIN_QUEUE_COUNTS
          ? AdminQueueCountsDataSchema.safeParse(data)
          : undefined;
  if (!parsed?.success) return undefined;
  const event = parsed.data as { queue: string; case_ids?: string[]; media_id?: string | null };
  const desk = deskOf(event.queue);
  if (!desk) return undefined;
  return {
    desk,
    queue: event.queue,
    caseIds: event.case_ids ?? [],
    mediaId: event.media_id ?? null,
  };
};

/**
 * P-1248 (TRX-1022; coordinator, 29 Dec 2026): the review lists' timers. Live, a safety poll for a
 * notification lost while the worker's listener reconnected; otherwise as before P-1247.
 */
export const REVIEW_POLL_MS = { live: 120_000, down: 30_000 } as const;

export const reviewPollMs = (live: boolean): number =>
  live ? REVIEW_POLL_MS.live : REVIEW_POLL_MS.down;

type Permissions = AdminMe['permissions'] | undefined;
type Scope = AdminMe['permissions'][number]['scopes'][number];

const scopesOf = (permissions: Permissions, key: string): Scope[] =>
  (permissions ?? []).find((p) => p.key === key)?.scopes ?? [];

/** Whether `inner` is no wider than `outer`: global covers all, else each scope is held in both. */
const covered = (inner: Scope[], outer: Scope[]) =>
  outer.some((scope) => scope.kind === 'global') ||
  inner.every((scope) =>
    outer.some((other) => other.kind === scope.kind && other.value === scope.value),
  );

/**
 * Whether a review list is live for this admin: the stream's events for its queues reach them for
 * every row the list shows. A14's cases and A13's media are sent to their own permission, so
 * holding it in any scope is enough (P-1236). A14's reports are read under `reports.read`, but their
 * cases' events go to `cases.read`: live only when every report scope is covered by a case scope.
 */
export const reviewLiveFor = (
  page: 'cases' | 'reports' | 'media',
  permissions: Permissions,
): boolean => {
  if (page === 'cases') return scopesOf(permissions, 'cases.read').length > 0;
  if (page === 'media') return scopesOf(permissions, 'media.moderate').length > 0;
  const reports = scopesOf(permissions, 'reports.read');
  return reports.length > 0 && covered(reports, scopesOf(permissions, 'cases.read'));
};
