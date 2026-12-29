import {
  ADMIN_CASE_CLAIMED,
  ADMIN_CASE_UPDATED,
  ADMIN_QUEUE_COUNTS,
  AdminCaseClaimedDataSchema,
  AdminCaseUpdatedDataSchema,
  AdminQueueCountsDataSchema,
} from '@1minitman/contracts';

// P-1247 (TRX-1021): what A14's case and report pages and A13's media queue read again on the
// admin stream's case events. Since P-1236 the stream sends each admin the events for the rows
// their reads show, in any scope. A new case or upload is not announced yet (P-1248), so the pages
// keep their 30-second timers; the events make an admin's claim, release or decision show at once.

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
