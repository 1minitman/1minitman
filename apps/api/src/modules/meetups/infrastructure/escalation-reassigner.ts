import { sql } from 'drizzle-orm';
import type { QueueReassigner } from '../../admin-access';

// Rule 30 (MOD-13-API-09, P-0588; MOD-01 rule 41, GAP-MOD01-31): when an admin is deactivated,
// the escalations assigned to them that are still open go back to the desk (unassigned), or to
// the admin the requester picked. Resolved and false-alarm ones keep their assignee, as history.
// It runs in the deactivation's transaction, which audits each result as `admin.queue.reassign`.

export const escalationReassigner: QueueReassigner = {
  kind: 'safety_escalation',
  async reassign(tx, { adminId, reassignTo }) {
    const rows = (await tx.execute(sql`
      UPDATE safety_escalations SET assigned_admin_id = ${reassignTo}::uuid
       WHERE assigned_admin_id = ${adminId}::uuid AND status NOT IN ('resolved', 'false_alarm')
      RETURNING id`)) as unknown as unknown[];
    return rows.length;
  },
};
