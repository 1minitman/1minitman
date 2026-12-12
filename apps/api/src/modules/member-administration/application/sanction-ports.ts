import type { Tx } from '@1minitman/db';
import type { AuditContext } from '../../admin-access';
import type { AccountStatus, RestrictionKind } from '../domain/standing';

// The ports of A11 restrict, suspend and lift (MOD-05-API-05, P-0401, TRX-214). Sessions are ended
// through MOD-03's `SessionTokens` (`revoke` in the caller's transaction, `deny` after commit);
// the billing port is MOD-05-API-04's `BillingPort` (member-actions-ports.ts).

/** Who is acting: the audit context, the admin, and the route's permission (for the scope check). */
export interface SanctionActor {
  context: AuditContext;
  adminId: string;
  permission: string;
}

/**
 * MOD-03's session tokens, the part that ends sessions inside the caller's transaction (answers
 * the ids); the ids go on MOD-05-API-04's `SessionDenyList` after commit.
 */
export interface MemberSessionRevoker {
  revoke(tx: Tx, input: { memberId: string; reason: 'admin' | 'suspended' }): Promise<string[]>;
}

export interface SanctionView {
  id: string;
  member_id: string;
  kind: RestrictionKind;
  scope: string[];
  reason_code: string;
  member_message_key: string | null;
  starts_at: string;
  ends_at: string | null;
  lifted_at: string | null;
  lifted_by: string | null;
  paid_days_credited: number;
  account_status: AccountStatus;
}

/** What follows the commit: the member's sockets, the denylist and billing. */
export interface SanctionOutcome {
  sanction: SanctionView;
  revokedSessions: string[];
}
