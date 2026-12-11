import {
  BroadcastAudienceSchema,
  BroadcastContentSchema,
  BroadcastEstimateSchema,
  BROADCAST_CHANNELS,
} from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ProblemError } from '../../../platform/errors';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { BROADCAST_SCHEDULE_ACTION } from '../domain/broadcasts';
import {
  BROADCAST_PLAIN,
  checkSource,
  LIVE_APPROVAL,
  lockBroadcast,
  rows,
} from './broadcast-repository';

// Rule 15 ([ADM A26], [SQL]): a broadcast is scheduled, sent or marked sent only after a second
// admin approves it, and the approval shows its estimate. Registered with the MOD-01 engine: the
// request writes `broadcast.schedule.request` and moves the draft to `pending_approval`; a
// rejection or the requester's cancel returns it to `draft`; the approval writes
// `broadcast.schedule` and makes it `scheduled` (at `scheduled_for`, or now). A broadcast
// cancelled meanwhile is no longer `pending_approval`, so approving it is refused and nothing is
// scheduled (GAP-MOD11-34).

/** The draft as the approver sees it: what is sent, to whom, when, and its estimate. */
const change = z
  .object({
    name: z.string(),
    category_key: z.string(),
    channels: z.array(z.enum(BROADCAST_CHANNELS)).min(1),
    audience: BroadcastAudienceSchema,
    template_code: z.string().nullable(),
    content: BroadcastContentSchema.nullable(),
    deep_link: z.string().nullable(),
    scheduled_for: z.string().nullable(),
    estimate: BroadcastEstimateSchema,
  })
  .strict();
export type BroadcastScheduleChange = z.infer<typeof change>;

const FIELDS = Object.keys(change.shape) as (keyof BroadcastScheduleChange)[];

const illegal = (detail: string) => ({ code: 'illegal_state' as const, details: { detail } });

export const broadcastScheduleExecutor: ApprovalExecutor<BroadcastScheduleChange> = {
  action: BROADCAST_SCHEDULE_ACTION,
  permissionKey: 'notifications.broadcast',
  targetType: 'broadcast_campaigns',
  parse: (value) => change.safeParse(value).data ?? null,
  async current(tx, id) {
    const row = id === null ? null : await lockBroadcast(tx, id);
    return row ? Object.fromEntries(FIELDS.map((field) => [field, row[field] ?? null])) : null;
  },
  /**
   * Asked: the draft is still a draft. Approved: it still waits on a request (a cancel ends
   * that). Both times rule 17 holds against the catalogue as it is now.
   */
  async check(tx, id, wanted) {
    const row = id === null ? null : await lockBroadcast(tx, id);
    if (!row) return null;
    const [stored] = await rows(tx, sql`SELECT status FROM broadcast_campaigns WHERE id = ${id}`);
    if (row.status !== 'draft' && stored?.status !== 'pending_approval') {
      return illegal(`The broadcast is ${String(row.status)}.`);
    }
    const problem = await checkSource(tx, wanted);
    return problem
      ? {
          code: 'validation',
          details: {
            errors: [{ path: problem.path, code: 'invalid_format', message: problem.message }],
          },
        }
      : null;
  },
  async afterRequest(tx: Tx, { approvalId, targetId }) {
    const moved = await rows(
      tx,
      sql`UPDATE broadcast_campaigns b
             SET status = 'pending_approval', approval_id = ${approvalId}, updated_at = now()
           WHERE b.id = ${targetId}
             AND (b.status = 'draft' OR (b.status = 'pending_approval' AND NOT ${LIVE_APPROVAL}))
          RETURNING b.id`,
    );
    // Two requests at once: the second finds the draft already waiting, and is undone.
    if (moved.length === 0) {
      throw new ProblemError('illegal_state', {
        detail: 'The broadcast already waits for approval.',
      });
    }
  },
  async onClosed(tx, { approvalId, targetId }) {
    await tx.execute(sql`
      UPDATE broadcast_campaigns
         SET status = 'draft', approval_id = NULL, updated_at = now()
       WHERE id = ${targetId} AND status = 'pending_approval' AND approval_id = ${approvalId}`);
  },
  async execute(tx, { approvalId, targetId }) {
    const [done] = await rows(
      tx,
      sql`UPDATE broadcast_campaigns
             SET status = 'scheduled', scheduled_for = coalesce(scheduled_for, now()),
                 updated_at = now()
           WHERE id = ${targetId} AND status = 'pending_approval' AND approval_id = ${approvalId}
          RETURNING status, scheduled_for, approval_id`,
    );
    // `check` ran on the locked row in this transaction, so the row is there and waiting.
    if (!done) throw new Error(`broadcast ${String(targetId)} was not waiting on ${approvalId}`);
    return {
      before: { status: 'pending_approval', approval_id: approvalId },
      after: {
        status: done.status,
        scheduled_for: new Date(done.scheduled_for as string).toISOString(),
        approval_id: approvalId,
      },
      plain: BROADCAST_PLAIN,
    };
  },
};

/** Registers the broadcast executor with the MOD-01 engine; called once at start-up. */
export const registerBroadcastExecutors = (registry: ApprovalRegistry): void => {
  registry.register(broadcastScheduleExecutor);
};
