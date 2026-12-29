import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import { randomUUID } from 'node:crypto';
import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { Logger } from '../platform/logger';

// `entitlements.reconcile` (MOD-10-WRK-02, P-0526; plan §4.2, §8 row 13; TRX-313). Hourly
// (`20 * * * *`, migration 0113). `v_role_drift` lists members whose cached `users.role` or
// `users.plan` differs from `compute_member_role()` over their grants; it must be empty [DD §10].
// For each drifted member, in one transaction:
// - `refresh_member_role(member, 'entitlements_reconcile', 'system')` makes the cache match the
//   grants and writes `role_history` (rule 4: the role changes only there);
// - a member with a store or Flutterwave subscription also gets a restore row
//   (`restore:<member>:reconcile-<run>`, P-0511's hand-off, coordinator 15 Dec 2026), so
//   `billing.sync` re-reads the provider and corrects the grants themselves if they are wrong.
//   One row per member per run: a second pass of the same run adds nothing.
// After each commit the member's `ent:` cache is cleared and `entitlements.changed` published.
// When any member drifted, the holders of `billing.read` (A19) get one console notification
// per run.

/** Members repaired per pass. */
export let RECONCILE_BATCH = 200;
/** Tests only: a small page proves the paging. */
export const setReconcileBatchForTest = (n: number) => {
  RECONCILE_BATCH = n;
};

/** The permission whose holders are told about drift: the one that opens A19. */
export const DRIFT_PERMISSION = 'billing.read';
export const DRIFT_TYPE = 'billing.role_drift';
/** The `role_history` reason of a repair. */
export const DRIFT_REASON = 'entitlements_reconcile';
/** The providers a restore row re-reads (stores through RevenueCat, and Flutterwave). */
export const RESYNC_PROVIDERS = ['app_store', 'google_play', 'flutterwave'] as const;

export interface EntitlementsReconcileDeps {
  database: Database;
  logger: Logger;
  /** After each repair's commit: clears `ent:{member}` and publishes `entitlements.changed`. */
  notify(memberId: string): Promise<void>;
}

export interface EntitlementsReconcileOutcome {
  drifted: number;
  repaired: number;
  resyncs: number;
  notified: number;
}

/** The restore row of one member in one run (P-0511's prefix, so `billing.sync` acts on it). */
export const reconcileRestoreId = (memberId: string, runId: string) =>
  `restore:${memberId}:reconcile-${runId}`;

const repairOne = async (
  database: Database,
  memberId: string,
  runId: string,
): Promise<{ repaired: boolean; resync: boolean }> =>
  withWorkerTx(database, async (tx) => {
    // Still drifted inside the transaction (another run may have repaired it since the read).
    const [drift] = await tx.execute<{ user_id: string }>(sql`
      SELECT user_id::text AS user_id FROM v_role_drift WHERE user_id = ${memberId}::uuid`);
    if (!drift) return { repaired: false, resync: false };
    await tx.execute(
      sql`SELECT refresh_member_role(${memberId}::uuid, ${DRIFT_REASON}, 'system'::actor_kind_t)`,
    );
    const [billed] = await tx.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM subscriptions
       WHERE user_id = ${memberId}::uuid
         AND provider::text = ANY(${`{${RESYNC_PROVIDERS.join(',')}}`}::text[])`);
    if (!billed || billed.n === 0) return { repaired: true, resync: false };
    const eventId = reconcileRestoreId(memberId, runId);
    const inserted = await tx.execute<{ id: string }>(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status)
      VALUES ('revenuecat', ${eventId}, 'RESTORE', true,
              ${JSON.stringify({ event: { id: eventId, type: 'RESTORE', app_user_id: memberId } })}::jsonb,
              'received')
      ON CONFLICT (provider, event_id) DO NOTHING
      RETURNING id::text AS id`);
    return { repaired: true, resync: inserted.length > 0 };
  });

/**
 * One `admin_notifications` row per active `billing.read` holder, once per run. Priority 1
 * (P-1089, TRX-865; coordinator ruling, 26 Dec 2026): `v_role_drift` must be empty, so a repair is
 * an alert, and priority 1 also sends it out (P-1087's external alerts).
 */
export const DRIFT_PRIORITY = 1;

const notifyFinance = async (database: Database, runId: string, drifted: number) => {
  const rows = await database.sql<{ admin_id: string }[]>`
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT DISTINCT u.id, ${DRIFT_TYPE}, ${DRIFT_PRIORITY}::smallint,
           ${`entitlements.reconcile: ${drifted} repaired`},
           ${ADMIN_NOTICE_LINKS.roleDrift()}, ${`${DRIFT_TYPE}:${runId}`}
      FROM admin_users u
      JOIN admin_user_roles ur ON ur.admin_id = u.id
                              AND ur.revoked_at IS NULL
                              AND (ur.expires_at IS NULL OR ur.expires_at > now())
      JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
      JOIN admin_role_permissions rp ON rp.role_id = r.id AND rp.permission_key = ${DRIFT_PERMISSION}
     WHERE u.status = 'active'
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING admin_id`;
  return rows.length;
};

export const runEntitlementsReconcile = async (
  deps: EntitlementsReconcileDeps,
  {
    signal,
    runId = randomUUID(),
    onlyUsers,
  }: {
    signal?: AbortSignal;
    /** The run's id: names its restore rows and its notification. */
    runId?: string;
    /** Tests only: consider these members and no others (the suites share a database). */
    onlyUsers?: readonly string[];
  } = {},
): Promise<EntitlementsReconcileOutcome> => {
  const { database } = deps;
  const scoped = onlyUsers
    ? database.sql`AND user_id = ANY(${`{${onlyUsers.join(',')}}`}::uuid[])`
    : database.sql``;
  const outcome: EntitlementsReconcileOutcome = {
    drifted: 0,
    repaired: 0,
    resyncs: 0,
    notified: 0,
  };
  // Pages on the member id: a repair takes its member out of the view, and a member who drifts
  // again at once is not met twice in one run.
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const page = await database.sql<{ user_id: string }[]>`
      SELECT user_id::text AS user_id FROM v_role_drift
       WHERE user_id > ${after}::uuid ${scoped}
       ORDER BY user_id LIMIT ${RECONCILE_BATCH}`;
    for (const { user_id: memberId } of page) {
      if (signal?.aborted) break;
      outcome.drifted += 1;
      const done = await repairOne(database, memberId, runId);
      if (!done.repaired) continue;
      outcome.repaired += 1;
      if (done.resync) outcome.resyncs += 1;
      await deps.notify(memberId).catch(() => undefined);
    }
    if (signal?.aborted || page.length < RECONCILE_BATCH) break;
    after = page.at(-1)!.user_id;
  }
  if (outcome.repaired > 0)
    outcome.notified = await notifyFinance(database, runId, outcome.repaired);
  return outcome;
};
