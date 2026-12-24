import { z } from '@hono/zod-openapi';

/*
 * A04 queue counts (MOD-00-ADM-03, P-0893; [ADM A04] "Badge review 14 · 3 overdue"; coordinator,
 * 24 Dec 2026): the open and overdue items of each review queue the admin may read, in the admin's
 * own scope, counted as the queue's own list counts them. The stream's `queue.counts` carries the
 * queue only, so the console reads these again on it.
 */

/** The queues counted, with the console module and the read permission each needs. */
export const QUEUE_COUNTS = [
  { queue: 'badges', module: 'A12', permission: 'badges.review' },
  { queue: 'media', module: 'A13', permission: 'media.moderate' },
  { queue: 'cases', module: 'A14', permission: 'cases.read' },
  { queue: 'escalations', module: 'A15', permission: 'safety.escalations' },
  { queue: 'appeals', module: 'A16', permission: 'appeals.decide' },
] as const;
export const QUEUE_COUNT_IDS = QUEUE_COUNTS.map((item) => item.queue) as [
  (typeof QUEUE_COUNTS)[number]['queue'],
  ...(typeof QUEUE_COUNTS)[number]['queue'][],
];

export const AdminQueueCountSchema = z
  .object({
    queue: z.enum(QUEUE_COUNT_IDS),
    /** Waiting or being worked: not yet decided or closed. */
    open: z.number().int().nonnegative(),
    /** Open and past its due time; null where the queue has no due time (the safety desk). */
    overdue: z.number().int().nonnegative().nullable(),
  })
  .openapi('AdminQueueCount');

export const AdminQueueCountListSchema = z
  .object({ items: z.array(AdminQueueCountSchema) })
  .openapi('AdminQueueCountList');
