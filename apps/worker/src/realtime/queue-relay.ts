import { CASE_KINDS, EventTypeSchema, TimestampSchema } from '@1minitman/contracts';
import { z } from 'zod';
import { timeoutValue, type PublishTimeout } from '../platform/redis-timeouts';
import { ADMIN_ALL_CHANNEL, ADMIN_EVENT_TIMEOUT_MS, QUEUE_COUNTS_EVENT } from './admin-events';

// P-1248 (TRX-1022): the admin console's review queues hear of every new case. Migration 0347
// announces each new review case, and each prompt answer entering review, on the database channel
// `admin_queue_changed` as its queue (kind) and the member's country. The worker listens there (one
// direct connection, `listenForQueueChanges`) and publishes the API's `queue.counts` for that queue
// to `ch:admin:all`, scoped as P-1236 rules, so each admin whose reads would show the new row
// refetches. Once only: two worker replicas both hear each notification, and the first to claim
// its random id in Redis publishes it.

/** A queue the console reads again on `queue.counts`: the permission and read rule of its page. */
export interface RelayedQueue {
  permission: string;
  rule: 'cases' | 'review';
}

/** The API's own permission and rule for each queue's `queue.counts` (P-1236). */
export const RELAYED_QUEUES: Readonly<Record<string, RelayedQueue>> = {
  // A14 (MOD-09): `safetyCaseEvents`, cases.read, rule 15.
  report: { permission: 'cases.read', rule: 'cases' },
  safety_escalation: { permission: 'cases.read', rule: 'cases' },
  abuse_rule_hit: { permission: 'cases.read', rule: 'cases' },
  payment_risk: { permission: 'cases.read', rule: 'cases' },
  // A13 (MOD-04): `moderationEvents`, media.moderate, the review queues' rule.
  media_review: { permission: 'media.moderate', rule: 'review' },
  face_mismatch_review: { permission: 'media.moderate', rule: 'review' },
  prompts: { permission: 'media.moderate', rule: 'review' },
  // A10 badges (MOD-06): `badgeEvents`, badges.review.
  badge_review: { permission: 'badges.review', rule: 'review' },
};

/**
 * Queues with no stream-driven page and no `queue.counts` of their own in the API yet: heard and
 * left. A kind added to `case_kind_t` must be listed in one of the two (the guard test).
 */
export const UNRELAYED_QUEUES: readonly string[] = ['group_review', 'appeal', 'restriction_review'];

/** Every queue 0347 announces: the case kinds, and `prompts`. */
export const ANNOUNCED_QUEUES: readonly string[] = [...CASE_KINDS, 'prompts'];

const QueueChangeSchema = z.strictObject({
  kind: z.string().min(1).max(60),
  country: z.string().length(2).nullable(),
  n: z.uuid(),
});
export type QueueChange = z.infer<typeof QueueChangeSchema>;

/** A notification's payload, or undefined when it is not one 0347 sends. */
export const parseQueueChange = (payload: string): QueueChange | undefined => {
  try {
    const parsed = QueueChangeSchema.safeParse(JSON.parse(payload));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

/** The API's `queue.counts` for a queue, as its hub publishes it to `ch:admin:all`. */
export const queueCountsMessage = (change: QueueChange, relayed: RelayedQueue, at: Date) =>
  JSON.stringify({
    type: EventTypeSchema.parse(QUEUE_COUNTS_EVENT),
    data: { queue: change.kind },
    permission: relayed.permission,
    scope: {
      rule: relayed.rule,
      queue: change.kind,
      ...(change.country ? { country: change.country } : {}),
    },
    at: TimestampSchema.parse(at.toISOString()),
  });

/** How long a notification's id is held in Redis, so a second replica skips it. */
export const QUEUE_RELAY_ONCE_SECONDS = 300;
export const queueRelayOnceKey = (n: string) => `adminq:once:${n}`;

export interface QueueRelayRedis {
  send(command: string, args: string[]): Promise<unknown>;
  publish(channel: string, message: string): Promise<unknown>;
}

export type QueueRelayOutcome = 'published' | 'duplicate' | 'unrelayed' | 'malformed';

const withTimeout = async <T>(work: Promise<T>, timeout: PublishTimeout): Promise<T> => {
  const ms = timeoutValue(timeout);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`relay timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** Relays one notification: claims its id, then publishes. A Redis failure rejects. */
export const createQueueRelay = (
  redis: QueueRelayRedis,
  {
    timeoutMs = ADMIN_EVENT_TIMEOUT_MS,
    now = () => new Date(),
  }: { timeoutMs?: PublishTimeout; now?: () => Date } = {},
) => ({
  async relay(payload: string): Promise<QueueRelayOutcome> {
    const change = parseQueueChange(payload);
    if (!change) return 'malformed';
    const relayed = RELAYED_QUEUES[change.kind];
    if (!relayed) return 'unrelayed';
    const claimed = await withTimeout(
      redis.send('SET', [
        queueRelayOnceKey(change.n),
        '1',
        'NX',
        'EX',
        String(QUEUE_RELAY_ONCE_SECONDS),
      ]),
      timeoutMs,
    );
    if (claimed !== 'OK') return 'duplicate';
    await withTimeout(
      redis.publish(ADMIN_ALL_CHANNEL, queueCountsMessage(change, relayed, now())),
      timeoutMs,
    );
    return 'published';
  },
});
