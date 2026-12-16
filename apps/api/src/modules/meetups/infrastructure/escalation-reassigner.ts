import { sql } from 'drizzle-orm';
import type { QueueReassigner } from '../../admin-access';
import { escalationCoveredBy } from '../domain/escalations';

// Rule 30 (MOD-13-API-09, P-0588; MOD-01 rule 41, GAP-MOD01-31): when an admin is deactivated,
// the escalations assigned to them that are still open go back to the desk (unassigned), or to
// the admin the requester picked; one that admin's `safety.escalations` scope does not cover goes
// back to the desk instead, as support tickets do (#540; coordinator, 16 Dec 2026). The
// deactivation never fails on it. Resolved and false-alarm ones keep their assignee, as history.
// It runs in the deactivation's transaction, which audits each result as `admin.queue.reassign`.

export const escalationReassigner: QueueReassigner = {
  kind: 'safety_escalation',
  async reassign(tx, { adminId, reassignTo }) {
    const to = reassignTo
      ? sql`CASE WHEN ${escalationCoveredBy(sql`${reassignTo}::uuid`, {
          country: sql`u.country::text`,
          cityId: sql`p.city_id`,
        })} THEN ${reassignTo}::uuid END`
      : sql`NULL::uuid`;
    const rows = (await tx.execute(sql`
      UPDATE safety_escalations e SET assigned_admin_id = ${to}
        FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE u.id = e.user_id AND e.assigned_admin_id = ${adminId}::uuid
         AND e.status NOT IN ('resolved', 'false_alarm')
      RETURNING e.id`)) as unknown as unknown[];
    return rows.length;
  },
};
