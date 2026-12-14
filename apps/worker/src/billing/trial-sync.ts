import type postgres from 'postgres';
import { BillingSyncRefusal } from './sync-common';

// The web trial's grant (MOD-10-API-06, P-0513, TRX-300). start_trial() (0119) stores a
// `trial_start:<trial id>` hand-off; billing.sync grants Premium from the trial's start to its end
// through grant_entitlement, the only writer of grants (rule 4; api-coordinator, 14 Dec 2026), and
// its caller tells the member's devices (entitlements.changed). The grant is idempotent on its
// start, so a replay adds nothing. A trial cancelled before this run keeps its access to `ends_at`
// (ruled), so it is granted all the same; one already over needs no grant.

type Tx = postgres.TransactionSql;

export interface StoredTrialStart {
  source?: string;
  data?: { trial_id?: unknown; member_id?: unknown };
}

export const isTrialStart = (payload: unknown): payload is StoredTrialStart =>
  (payload as StoredTrialStart | null)?.source === 'trial_start';

export const applyTrialStart = async (tx: Tx, payload: StoredTrialStart): Promise<string> => {
  const id = payload.data?.trial_id;
  const member = payload.data?.member_id;
  if (typeof id !== 'string' || typeof member !== 'string') {
    throw new BillingSyncRefusal('unreadable_event');
  }
  const [trial] = await tx<{ live: boolean }[]>`
    SELECT ends_at > now() AS live FROM trials
     WHERE id = ${id}::uuid AND user_id = ${member}::uuid AND provider = 'flutterwave'`;
  if (!trial) throw new BillingSyncRefusal('unknown_trial');
  if (trial.live) {
    await tx`
      SELECT grant_entitlement(${member}::uuid, 'trial', ${id}::uuid, 'premium', t.started_at,
                               t.ends_at, 'trial.start')
        FROM trials t WHERE t.id = ${id}::uuid`;
  }
  return member;
};
