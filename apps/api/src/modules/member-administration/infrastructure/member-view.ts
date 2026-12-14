import type { AuditedRow, AuditFn } from '../../admin-access';

/** The audit action of opening a member (plan §4.1 `GET /members/:id`). */
export const MEMBER_VIEW_ACTION = 'member.view';

/**
 * Rule 7: opening a member writes `member.view`, in the transaction of the read that opens it.
 * It takes the `audit` of `withAuditedAdminTx`, so the row rolls back with a failed read and,
 * once the read commits, reaches the `audit.appended` listeners like every other admin audit row.
 * No `before` or `after`: the row says who looked at whom, under which permission and why, and
 * nothing of what was shown. MOD-05-API-03's `GET /members/:id` calls it.
 */
export const recordMemberView = (audit: AuditFn, memberId: string): Promise<AuditedRow> =>
  audit({ action: MEMBER_VIEW_ACTION, targetType: 'users', targetId: memberId });
