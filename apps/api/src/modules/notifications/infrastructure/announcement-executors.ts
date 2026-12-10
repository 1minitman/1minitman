import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { isEveryone } from '../domain/announcements';
import { fieldErrors, keysProblem, lockAnnouncement } from './announcement-repository';

// Rule 18 (GAP-MOD11-42, coordinator 10 Dec 2026): an announcement to every member (`{}`) is
// published only after a second admin approves. The request carries the `ETag` the requester
// saw, and `current` answers the row's own, so any edit while the request waits (a key, the
// audience) makes the approval stale instead of publishing what the approver never read. The
// rules are checked when asked and again on the locked row when approved.

export const PUBLISH_ACTION = 'announcement.publish';

const change = z
  .object({ status: z.literal('published'), etag: z.string().min(1).max(40) })
  .strict();
type PublishChange = z.infer<typeof change>;

const illegal = (cause: string) => ({ code: 'illegal_state' as const, details: { cause } });

export const publishExecutor: ApprovalExecutor<PublishChange> = {
  action: PUBLISH_ACTION,
  permissionKey: 'announcements.manage',
  targetType: 'in_app_announcements',
  parse: (value) => change.safeParse(value).data ?? null,
  async current(tx, id) {
    const row = id === null ? null : await lockAnnouncement(tx, id);
    return row ? { status: row.status as string, etag: row.etag as string } : null;
  },
  async check(tx: Tx, id, { etag }) {
    const row = id === null ? null : await lockAnnouncement(tx, id);
    if (!row) return null;
    if (row.etag !== etag) {
      return {
        code: 'precondition_failed',
        details: { detail: 'The announcement changed since it was read.' },
      };
    }
    if (row.status !== 'draft') return illegal('not_draft');
    if (!isEveryone(row.audience as Record<string, unknown>)) return illegal('not_everyone');
    const problem = await keysProblem(tx, row);
    return problem
      ? { code: 'validation', details: fieldErrors(problem.path, problem.message) }
      : null;
  },
  async execute(tx, { targetId, approvalId }) {
    await tx.execute(sql`
      UPDATE in_app_announcements SET status = 'published', approval_id = ${approvalId}
       WHERE id = ${targetId}`);
    return {
      before: { status: 'draft', approval_id: null },
      after: { status: 'published', approval_id: approvalId },
      plain: ['status', 'approval_id'],
    };
  },
};

/** Registers the announcement executor with the MOD-01 engine; called once at start-up. */
export const registerAnnouncementExecutors = (registry: ApprovalRegistry): void => {
  registry.register(publishExecutor);
};
