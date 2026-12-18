import { withWorkerTx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { defineJob } from '../platform/job';

// MOD-12-WRK-02 (P-0617, TRX-402; GAP-MOD12-09, GAP-MOD00-33): `group_invites.expire`, hourly
// (migration 0007's row, TRX-049). A pending invite past `expires_at` becomes `expired`, which
// frees the one-pending-invite slot for its group and invitee (`uq_group_invite_pending`). The
// API already treats such an invite as expired on read and refuses to accept it (MOD-12 rule 16);
// this makes the row say so. The plan names no event or notification for an expiry, so none is
// sent. `responded_at` stays empty: nobody answered.
//
// Each batch is one short transaction: a single conditional UPDATE over the oldest due rows,
// taken with `FOR UPDATE SKIP LOCKED`, so two runs at once never take the same row and never
// wait on each other, and an invite answered meanwhile (no longer `pending`) is left alone. A
// rerun finds nothing to do.

export const GROUP_INVITES_EXPIRE_JOB = 'group_invites.expire';
export const GROUP_INVITES_EXPIRE_BATCH = 1000;

export interface ExpireOptions {
  batchSize?: number;
  /** Tests only: limit the run to these groups' invites, as the suites share one database. */
  onlyGroups?: string[];
}

export const createGroupInvitesExpire = (options: ExpireOptions = {}) =>
  defineJob({
    name: GROUP_INVITES_EXPIRE_JOB,
    async handle(_payload, { database, logger, signal }) {
      const batchSize = options.batchSize ?? GROUP_INVITES_EXPIRE_BATCH;
      const scope = options.onlyGroups
        ? sql`AND group_id IN (${onlyIn(options.onlyGroups)})`
        : sql``;
      let expired = 0;
      let batches = 0;
      for (;;) {
        if (signal?.aborted) break;
        const changed = await withWorkerTx(
          database,
          async (tx) =>
            (
              await tx.execute<{ id: string }>(sql`
              UPDATE group_invites SET status = 'expired'
               WHERE id IN (
                 SELECT id FROM group_invites
                  WHERE status = 'pending' AND expires_at <= now() ${scope}
                  ORDER BY expires_at
                  LIMIT ${batchSize}
                    FOR UPDATE SKIP LOCKED)
                 AND status = 'pending'
              RETURNING id::text AS id`)
            ).length,
        );
        expired += changed;
        batches += 1;
        if (changed < batchSize) break;
      }
      logger.info('group invites expired', { expired, batches });
    },
  });

export const groupInvitesExpire = createGroupInvitesExpire();

/** `$1::uuid, $2::uuid, …` for a test's group list; never empty (an empty list matches nothing). */
const onlyIn = (ids: string[]): SQL =>
  ids.length === 0
    ? sql`NULL::uuid`
    : sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
