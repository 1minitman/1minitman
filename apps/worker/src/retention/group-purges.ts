import { OPEN_ESCALATION_STATUSES, withWorkerTx, type Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { JobContext } from '../platform/job';
import { rowsByRuleOf, type RetentionPart } from './parts';
import { TIME_PURGE_BATCH } from './time-purges';

// MOD-12's retention (MOD-12-WRK-01, P-0765; TRX-540; GAP-MOD12-12 (a); [DD §7], TRX-058;
// coordinator rulings of 21 Dec 2026). Neither rule is a 1MM-DB-06 §5 row; both are registered.
//
//   * groups.deleted: a group deleted (0175's delete: status `deleted`, `deleted_at`) more than
//     GROUP_DAYS_AFTER_DELETE days ago is hard-deleted; the foreign keys remove its rules, members,
//     invites, messages, reactions and meet-ups (and, through them, RSVPs, proposals, feedback,
//     shares and safety check-ins). Escalations survive: their meet-up and check-in references are
//     ON DELETE SET NULL. Report evidence is untouched: group-message snapshots are frozen copies
//     (0217) and reports name their subject without a foreign key.
//     Kept, and counted in `held`, while any of these holds:
//       - a check-in of one of its meet-ups still has a location (not yet purged by
//         safety.location.purge: DB-06 §5 times the location, not the row, GAP-MOD13-27);
//       - an escalation of one of its meet-ups or their check-ins is still open;
//       - a moderation case on a report about the group, one of its messages or meet-ups is open;
//       - a legal hold covers such a report (`report`), the owner (`user`), or a member who
//         checked in at one of its meet-ups (`user`); legal holds have no group scope;
//       - a `user` hold covers anyone with a membership row (current or past, any status) or
//         anyone who wrote one of its messages: their membership and messages are their data
//         (coordinator, 21 Dec 2026, review of #758).
//       - a `user` hold covers the sender or the recipient of one of its group-member DM requests
//         (P-0835, GAP-MOD12-13).
//     Its group-member DM requests (`dm_requests` of kind `group_member`) are deleted first, in
//     the same transaction (P-0835; GAP-MOD12-13; DECIDED, coordinator 22 Dec 2026: delete, not
//     detach): `dm_requests.group_id` is ON DELETE SET NULL, which their CHECK (a group-member
//     request names its group) would refuse, failing the purge. A chat such a request opened
//     survives: conversations do not reference dm_requests (it is the other way round), and
//     `conversations.opened_via` keeps how it began; a pending one is long dead (requests expire
//     at 14 days, the group went 30 days ago).
//   * group_invites.old: an invite created more than INVITE_DAYS days ago, in any state (a pending
//     invite expires at 14 days), unless a `user` hold covers the inviter or the invitee.
//
// Counts only; each batch is its own transaction, so a second run finds nothing more to do.

/** [DD §7] (TRX-058): a deleted group goes 30 days after its deletion. */
export const GROUP_DAYS_AFTER_DELETE = 30;
/** [DD §7] (TRX-058): an invite goes 90 days after it was sent. */
export const INVITE_DAYS = 90;

/** `moderation_cases.status` values of a case still being worked (as P-0738's group review). */
const OPEN_CASE_STATUSES = sql`('queued', 'claimed', 'awaiting_member')`;
const openEscalations = `{${OPEN_ESCALATION_STATUSES.join(',')}}`;

const days = (n: number) => sql`make_interval(days => ${n}::int)`;

/** Reports `r` about group `g`: the group itself, one of its messages or one of its meet-ups. */
const aboutGroup = (g: SQL) => sql`(
  (r.subject_type = 'group' AND r.subject_id = ${g})
  OR (r.subject_type = 'group_message'
      AND EXISTS (SELECT 1 FROM group_messages gm WHERE gm.group_id = ${g} AND gm.id = r.subject_id))
  OR (r.subject_type = 'meetup'
      AND EXISTS (SELECT 1 FROM meetups mu WHERE mu.group_id = ${g} AND mu.id = r.subject_id)))`;

/** What keeps deleted group `g` (owner `owner`). */
const groupHeld = (g: SQL, owner: SQL) => sql`(
  has_legal_hold('user', ${owner})
  -- A member, current or past: one probe of the (group_id, user_id) key per membership row, each
  -- an index lookup of uq_legal_hold_live.
  OR EXISTS (
    SELECT 1 FROM group_members gmb
     WHERE gmb.group_id = ${g} AND has_legal_hold('user', gmb.user_id))
  -- The sender or recipient of one of its group-member DM requests (P-0835).
  OR EXISTS (
    SELECT 1 FROM dm_requests d
     WHERE d.group_id = ${g} AND d.kind = 'group_member'
       AND (has_legal_hold('user', d.sender_id) OR has_legal_hold('user', d.recipient_id)))
  -- An author: driven from the protecting user holds (uq_legal_hold_live, few rows), each probing
  -- the group's messages by idx_group_msgs_room, so a long room is not walked message by message.
  OR EXISTS (
    SELECT 1 FROM legal_holds h
     WHERE h.scope_kind = 'user' AND h.status IN ('pending_approval', 'live')
       AND h.released_at IS NULL
       AND EXISTS (SELECT 1 FROM group_messages gm
                    WHERE gm.group_id = ${g} AND gm.sender_id = h.scope_id))
  OR EXISTS (
    SELECT 1 FROM meetups mu JOIN safety_checkins sc ON sc.meetup_id = mu.id
     WHERE mu.group_id = ${g}
       AND (sc.last_coarse_location IS NOT NULL OR has_legal_hold('user', sc.user_id)))
  OR EXISTS (
    SELECT 1 FROM safety_escalations se
     WHERE se.status = ANY (${openEscalations}::text[])
       AND (se.meetup_id IN (SELECT mu.id FROM meetups mu WHERE mu.group_id = ${g})
            OR se.checkin_id IN (SELECT sc.id FROM safety_checkins sc
                                   JOIN meetups mu ON mu.id = sc.meetup_id
                                  WHERE mu.group_id = ${g})))
  OR EXISTS (
    SELECT 1 FROM reports r
     WHERE ${aboutGroup(g)}
       AND (has_legal_hold('report', r.id)
            OR EXISTS (SELECT 1 FROM moderation_cases c
                        WHERE ((c.source_table = 'reports' AND c.source_id = r.id) OR c.id = r.case_id)
                          AND c.status IN ${OPEN_CASE_STATUSES}))))`;

export interface GroupPurgeOptions {
  signal?: AbortSignal;
  /** Tests only: rows per transaction. */
  batchSize?: number;
  /** Tests only: these groups (and their invites) and no others; the suites share a database. */
  onlyGroupIds?: readonly string[];
}

const scopeOf = (ids: readonly string[] | undefined) => (ids ? `{${ids.join(',')}}` : null);
const inScope = (column: SQL, scope: string | null) =>
  sql`(${scope}::uuid[] IS NULL OR ${column} = ANY (${scope}::uuid[]))`;

/** Deleted groups past their 30 days, not held, within the test scope. */
const groupDue = (scope: string | null) =>
  sql`g.status = 'deleted' AND g.deleted_at IS NOT NULL
      AND g.deleted_at < now() - ${days(GROUP_DAYS_AFTER_DELETE)}
      AND ${inScope(sql`g.id`, scope)}`;

const deleteInBatches = async (
  database: Database,
  run: (tx: Parameters<Parameters<typeof withWorkerTx>[1]>[0], size: number) => Promise<number>,
  { signal, batchSize = TIME_PURGE_BATCH }: GroupPurgeOptions,
): Promise<number> => {
  let deleted = 0;
  for (;;) {
    if (signal?.aborted) break;
    const removed = await withWorkerTx(database, (tx) => run(tx, batchSize));
    deleted += removed;
    if (removed < batchSize) break;
  }
  return deleted;
};

const count = async (database: Database, query: SQL): Promise<number> => {
  const [row] = (await database.db.execute(query)) as unknown as { n: number }[];
  return Number(row?.n ?? 0);
};

/**
 * Hard-deletes due deleted groups, their group-member DM requests first; answers the groups
 * deleted, the requests deleted with them and the groups kept by a hold.
 */
export const purgeDeletedGroups = async (
  database: Database,
  options: GroupPurgeOptions = {},
): Promise<{ groups: number; requests: number; held: number }> => {
  const scope = scopeOf(options.onlyGroupIds);
  let requests = 0;
  const groups = await deleteInBatches(
    database,
    async (tx, size) => {
      const due = (await tx.execute(sql`
        SELECT g.id::text AS id FROM groups g
         WHERE ${groupDue(scope)} AND NOT ${groupHeld(sql`g.id`, sql`g.owner_id`)}
         ORDER BY g.deleted_at, g.id
         LIMIT ${size}
         FOR UPDATE OF g SKIP LOCKED`)) as unknown as { id: string }[];
      if (due.length === 0) return 0;
      const ids = `{${due.map((row) => row.id).join(',')}}`;
      // GAP-MOD12-13: before the group, or its SET NULL would break their CHECK.
      requests += (
        (await tx.execute(sql`
          DELETE FROM dm_requests
           WHERE kind = 'group_member' AND group_id = ANY (${ids}::uuid[])
          RETURNING 1`)) as unknown as unknown[]
      ).length;
      return (
        (await tx.execute(sql`
          DELETE FROM groups WHERE id = ANY (${ids}::uuid[]) RETURNING 1`)) as unknown as unknown[]
      ).length;
    },
    options,
  );
  const held = await count(
    database,
    sql`SELECT count(*)::int AS n FROM groups g
         WHERE ${groupDue(scope)} AND ${groupHeld(sql`g.id`, sql`g.owner_id`)}`,
  );
  return { groups, requests, held };
};

/** Deletes invites past their 90 days whose inviter and invitee no hold covers. */
export const purgeOldGroupInvites = async (
  database: Database,
  options: GroupPurgeOptions = {},
): Promise<{ invites: number }> => {
  const scope = scopeOf(options.onlyGroupIds);
  const invites = await deleteInBatches(
    database,
    async (tx, size) =>
      (
        (await tx.execute(sql`
          DELETE FROM group_invites WHERE id IN (
            SELECT i.id FROM group_invites i
             WHERE i.created_at < now() - ${days(INVITE_DAYS)}
               AND NOT has_legal_hold('user', i.inviter_id)
               AND NOT has_legal_hold('user', i.invitee_id)
               AND ${inScope(sql`i.group_id`, scope)}
             ORDER BY i.created_at, i.id
             LIMIT ${size})
          RETURNING 1`)) as unknown as unknown[]
      ).length,
    options,
  );
  return { invites };
};

const run =
  (fn: (database: Database, options: GroupPurgeOptions) => Promise<Record<string, number>>) =>
  ({ database, signal }: JobContext) =>
    fn(database, signal ? { signal } : {});

/** MOD-12's deleted groups (P-0765), registered as `groups_deleted`. */
export const deletedGroupsRetentionPart = (): RetentionPart => ({
  name: 'groups.deleted',
  owner: 'MOD-12',
  rules: ['groups_deleted'],
  // P-1333: the groups deleted (their rows removed by cascade go uncounted); not `requests` (the
  // group-member DM requests, which the rule does not name) or `held` (kept).
  rowsByRule: rowsByRuleOf({ groups_deleted: ['groups'] }),
  run: run(purgeDeletedGroups),
});

/** MOD-12's old invites (P-0765), registered as `group_invites`. */
export const groupInvitesRetentionPart = (): RetentionPart => ({
  name: 'group_invites.old',
  owner: 'MOD-12',
  rules: ['group_invites'],
  rowsByRule: rowsByRuleOf({ group_invites: ['invites'] }),
  run: run(purgeOldGroupInvites),
});
