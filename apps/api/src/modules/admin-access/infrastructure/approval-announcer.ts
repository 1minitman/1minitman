import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { translate, type MessageKey } from '@1minitman/i18n';
import { sql } from 'drizzle-orm';
import type { AdminEventInput } from '../../../platform/realtime';
import type { ApprovalSettled, ApprovalStatus } from './approval-engine';

// The approval events and bell notifications (`MOD-01-API-07-followup-approval-events`, TRX-116),
// sent from the engine's `settled` hook after each committed request and decision.
//
// - `approval.created` (stream) and `approval.requested` (bell) when a request is made: to the
//   named approver, or else to every active admin who holds `approvals.decide` and the request's
//   permission in global scope; never to the requester. It is the waiting list's rule, and fails
//   closed the same way while a scope match for approvals is undefined (GAP-MOD01-20).
// - `approval.decided` (stream and bell) on every later status (approved, rejected, cancelled,
//   expired, failed, executed): to the requester and the admin who decided.
//
// Events carry ids and the status only, never the payload or the reason. Bell titles are
// rendered in English when written: admins have no locale yet.

export const APPROVAL_CREATED_EVENT = 'approval.created';
export const APPROVAL_DECIDED_EVENT = 'approval.decided';
/** The bell's type for a new request; the sources name it apart from the stream event. */
export const APPROVAL_REQUESTED_NOTIFICATION = 'approval.requested';

const DECIDE_PERMISSION = 'approvals.decide';
const TITLE_MAX = 120;

export interface ApprovalAnnouncerDeps {
  database: Database;
  /** Sends one event to one admin's live tabs (`AdminStreamHub.publishToAdmin`). */
  publishToAdmin: (adminId: string, event: AdminEventInput) => Promise<void>;
}

type RequestRow = {
  id: string;
  action: string;
  permission_key: string;
  status: ApprovalStatus;
  requested_by: string;
  approver_id: string | null;
  decided_by: string | null;
  expires_at: Date | string;
};

const label = (key: string, fallback: string): string => {
  const text = translate('en', key as MessageKey) as string | undefined;
  return text ?? fallback;
};

/** "Approval needed: Grant a role" / "Request done: Grant a role", at most 120 characters. */
export const approvalTitle = (action: string, status: ApprovalStatus): string => {
  const actionText = label(`admin.approvals.action.${action}`, action);
  const title =
    status === 'pending'
      ? label('admin.approvals.notification.requested', '').replace('{action}', actionText)
      : label('admin.approvals.notification.decided', '')
          .replace('{status}', label(`admin.approvals.status.${status}`, status))
          .replace('{action}', actionText);
  return [...title].slice(0, TITLE_MAX).join('');
};

export const createApprovalAnnouncer =
  ({ database, publishToAdmin }: ApprovalAnnouncerDeps) =>
  async (settled: ApprovalSettled): Promise<void> => {
    const { db } = database;
    const [row] = await db.execute<RequestRow>(sql`
      SELECT id, action, permission_key, status::text AS status, requested_by, approver_id,
             decided_by, expires_at
      FROM admin_approvals WHERE id = ${settled.approvalId}::uuid`);
    if (!row) return;
    // Announce the status the hook was told about: the row may have moved on since.
    const status = settled.status;
    const created = status === 'pending';

    let recipients: string[];
    if (created) {
      const rows = await db.execute<{ id: string }>(
        row.approver_id
          ? sql`SELECT id FROM admin_users
                WHERE id = ${row.approver_id}::uuid AND status = 'active'
                  AND id <> ${row.requested_by}::uuid`
          : sql`SELECT u.id FROM admin_users u
                WHERE u.status = 'active' AND u.id <> ${row.requested_by}::uuid
                  AND EXISTS (SELECT 1 FROM v_admin_effective_permissions d
                              WHERE d.admin_id = u.id AND d.permission_key = ${DECIDE_PERMISSION}
                                AND d.scope_kind = 'global')
                  AND EXISTS (SELECT 1 FROM v_admin_effective_permissions k
                              WHERE k.admin_id = u.id AND k.permission_key = ${row.permission_key}
                                AND k.scope_kind = 'global')`,
      );
      recipients = rows.map((recipient) => recipient.id);
    } else {
      recipients = [...new Set([row.requested_by, row.decided_by].filter((id) => id !== null))];
    }
    if (recipients.length === 0) return;

    const type = created ? APPROVAL_CREATED_EVENT : APPROVAL_DECIDED_EVENT;
    const data = created
      ? {
          approval_id: row.id,
          action: row.action,
          permission_key: row.permission_key,
          expires_at: new Date(row.expires_at).toISOString(),
        }
      : { approval_id: row.id, status };

    // The bell first: it is the record that survives a closed tab. Once per admin and status.
    const title = approvalTitle(row.action, status);
    const notificationType = created ? APPROVAL_REQUESTED_NOTIFICATION : APPROVAL_DECIDED_EVENT;
    const values = sql.join(
      recipients.map(
        (adminId) =>
          sql`(${adminId}::uuid, ${notificationType}, ${title}, ${ADMIN_NOTICE_LINKS.approval(row.id)},
               ${`approval:${row.id}:${status}`})`,
      ),
      sql`, `,
    );
    await db.execute(sql`
      INSERT INTO admin_notifications (admin_id, type, title, link, dedupe_key)
      VALUES ${values}
      ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`);

    // Each event addressed to one admin (`permission: null`): the filter sends it to that
    // admin's live tabs only. One failed publish does not stop the others.
    await Promise.allSettled(
      recipients.map((adminId) => publishToAdmin(adminId, { type, data, permission: null })),
    );
  };

export type ApprovalAnnouncer = ReturnType<typeof createApprovalAnnouncer>;
